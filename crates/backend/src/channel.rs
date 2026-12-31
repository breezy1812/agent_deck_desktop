//! The in-memory desktop command channel, scoped to this proxy lifetime.
use crate::{reply, IO_TIMEOUT};
use serde_json::{json, Value};
use std::{
    collections::{HashMap, VecDeque},
    fs::File,
    io::{self, Read},
    sync::Mutex,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use tokio::{io::AsyncReadExt, net::TcpStream, time::timeout};

const CLIENT_TTL: Duration = Duration::from_secs(90);
const COMMAND_TTL: Duration = Duration::from_secs(15);
const MAX_CLIENTS: usize = 128;
const MAX_COMMANDS: usize = 64;
const MAX_BODY: usize = 4096;
const OK: &str = "200 OK";
const EMPTY: &str = "204 No Content";

pub struct Channel {
    token: String,
    version: String,
    state: Mutex<State>,
}

#[derive(Default)]
struct State {
    clients: HashMap<String, Instant>,
    commands: VecDeque<(Instant, Value)>,
    seq: u64,
}

fn query(params: &str, key: &str) -> String {
    form_urlencoded::parse(params.as_bytes())
        .find(|(k, v)| k == key && !v.is_empty())
        .map(|(_, v)| v.into_owned())
        .unwrap_or_default()
}

impl Channel {
    pub fn load(path: Option<String>, version: Option<String>) -> io::Result<Option<Self>> {
        match (path, version) {
            (None, None) => Ok(None),
            (Some(path), Some(version)) => {
                let mut raw = String::new();
                File::open(path)?.take(256).read_to_string(&mut raw)?;
                let token = raw.trim();
                if raw.len() == 256
                    || !(32..=128).contains(&token.len())
                    || !token.bytes().all(|b| b.is_ascii_hexdigit())
                    || version.is_empty()
                    || version.len() > 128
                {
                    return Err(io::Error::other("invalid command channel settings"));
                }
                Ok(Some(Self {
                    token: token.to_owned(),
                    version,
                    state: Mutex::default(),
                }))
            }
            _ => Err(io::Error::other(
                "--token-file and --app-version must be supplied together",
            )),
        }
    }

    pub async fn handle(
        &self,
        socket: &mut TcpStream,
        req: &httparse::Request<'_, '_>,
        buffered: &[u8],
    ) -> io::Result<bool> {
        let target = req.path.unwrap_or("");
        let (path, params) = target.split_once('?').unwrap_or((target, ""));
        let route = match (req.method.unwrap_or(""), path) {
            (_, "/__adk/health") => "health",
            ("GET", "/__adk/poll") => "poll",
            ("POST", "/__adk/bye") => "bye",
            ("POST", "/__adk/open") => "open",
            ("POST", "/__adk/reload") => "reload",
            _ => return Ok(false),
        };
        let header = |name: &str| {
            req.headers
                .iter()
                .find(|h| h.name.eq_ignore_ascii_case(name))
                .map(|h| h.value)
        };
        let authenticated = constant_time_eq::constant_time_eq(
            header("x-adk-token").unwrap_or_default(),
            self.token.as_bytes(),
        );
        let length = header("content-length").map_or(Some(0), |bytes| {
            std::str::from_utf8(bytes).ok()?.parse::<usize>().ok()
        });
        let (status, body) = if matches!(route, "open" | "reload") && !authenticated {
            ("401 Unauthorized", json!({"error":"bad token"}))
        } else if header("transfer-encoding").is_some() || length.is_none() {
            ("400 Bad Request", json!({"error":"invalid framing"}))
        } else if length.unwrap_or_default() > MAX_BODY {
            (
                "413 Payload Too Large",
                json!({"error":"request too large"}),
            )
        } else {
            let mut data = vec![0u8; length.unwrap_or_default()];
            let n = buffered.len().min(data.len());
            data[..n].copy_from_slice(&buffered[..n]);
            timeout(IO_TIMEOUT, socket.read_exact(&mut data[n..])).await??;
            self.state
                .lock()
                .unwrap()
                .process(route, params, &data, &self.version, Instant::now())
        };
        let bytes = if status == EMPTY {
            vec![]
        } else {
            serde_json::to_vec(&body)?
        };
        reply(socket, status, "application/json", &bytes).await?;
        Ok(true)
    }
}

impl State {
    fn process(
        &mut self,
        route: &str,
        params: &str,
        body: &[u8],
        version: &str,
        now: Instant,
    ) -> (&'static str, Value) {
        self.clients
            .retain(|_, seen| now.duration_since(*seen) <= CLIENT_TTL);
        self.commands
            .retain(|(at, _)| now.duration_since(*at) <= COMMAND_TTL);
        let cid: String = query(params, "cid").chars().take(64).collect();
        match route {
            "health" => (
                OK,
                json!({"ok":true,"version":version,"clients":self.clients.len()}),
            ),
            "bye" => {
                self.clients.remove(&cid);
                (EMPTY, Value::Null)
            }
            "poll" => {
                if !cid.is_empty() {
                    if self.clients.len() >= MAX_CLIENTS && !self.clients.contains_key(&cid) {
                        return ("429 Too Many Requests", json!({"error":"too many clients"}));
                    }
                    self.clients.insert(cid, now);
                }
                let since = query(params, "since").parse::<u64>().ok();
                let cmds: Vec<_> = self
                    .commands
                    .iter()
                    .filter_map(|(_, entry)| {
                        since
                            .filter(|s| entry["seq"].as_u64() > Some(*s))
                            .map(|_| entry)
                    })
                    .collect();
                (OK, json!({"seq":self.seq,"cmds":cmds,"version":version}))
            }
            "open" | "reload" => {
                let mut id = String::new();
                if route == "open" {
                    let data = serde_json::from_slice::<Value>(body).unwrap_or_default();
                    id = data["id"]
                        .as_str()
                        .filter(|v| !v.is_empty())
                        .map(str::to_owned)
                        .unwrap_or_else(|| query(params, "id"));
                    if id.is_empty() || id.len() > MAX_BODY {
                        return ("400 Bad Request", json!({"error":"id is required"}));
                    }
                }
                let wall = SystemTime::now()
                    .duration_since(UNIX_EPOCH)
                    .unwrap_or_default()
                    .as_secs_f64();
                self.seq += 1;
                if self.commands.len() == MAX_COMMANDS {
                    self.commands.pop_front();
                }
                self.commands
                    .push_back((now, json!({"seq":self.seq,"type":route,"id":id,"ts":wall})));
                (OK, json!({"ok":true,"clients":self.clients.len()}))
            }
            _ => unreachable!(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn controls_follow_sequence_and_expire() {
        let mut s = State::default();
        let t = Instant::now();
        assert_eq!(s.process("poll", "cid=demo", b"", "v", t).1["seq"], 0);
        assert_eq!(s.process("open", "id=x%20y", b"", "v", t).1["clients"], 1);
        s.process("reload", "", b"", "v", t);
        assert_eq!(
            s.process("poll", "since=-1", b"", "v", t).1["cmds"],
            json!([])
        );
        let r = s.process("poll", "since=0", b"", "v", t).1;
        assert_eq!(r["cmds"][0]["id"], "x y");
        assert_eq!(r["cmds"][1]["type"], "reload");
        let later = t + Duration::from_secs(16);
        assert_eq!(
            s.process("poll", "since=0", b"", "v", later).1["cmds"],
            json!([])
        );
        assert_eq!(s.process("health", "", b"", "v", later).1["clients"], 1);
        assert_eq!(
            s.process("health", "", b"", "v", t + Duration::from_secs(91))
                .1["clients"],
            0
        );
    }
}
