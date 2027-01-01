//! WSL loopback frontend. Keep Python responsible for dynamic endpoints and upgrades.
//! Never log request bytes.
mod channel;
use channel::Channel;
use std::{
    collections::HashMap,
    env,
    fs::File,
    io::{self, Read, Write},
    net::{Ipv4Addr, SocketAddrV4},
    path::Path,
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::{
    io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt},
    net::{TcpListener, TcpStream},
    sync::Semaphore,
    time::{sleep_until, timeout, Instant},
};

const HEADER_LIMIT: usize = 64 * 1024;
const ASSET_LIMIT: u64 = 4 * 1024 * 1024;
const IO_TIMEOUT: Duration = Duration::from_secs(30);
const IDLE: Duration = Duration::from_secs(3600);

struct Asset {
    mime: &'static str,
    bytes: Vec<u8>,
}
type Assets = HashMap<&'static str, Asset>;

fn assets(dir: &Path) -> io::Result<Assets> {
    let mut result = Assets::new();
    for (name, mime) in [
        ("desktop.js", "text/javascript"),
        ("desktop.css", "text/css"),
        ("appearance.js", "text/javascript"),
    ] {
        let path = dir.join(name);
        if !path.symlink_metadata()?.is_file() {
            return Err(io::Error::other("expected regular static files"));
        }
        let mut bytes = vec![];
        File::open(path)?
            .take(ASSET_LIMIT + 1)
            .read_to_end(&mut bytes)?;
        if bytes.len() as u64 > ASSET_LIMIT {
            return Err(io::Error::other("asset too large"));
        }
        result.insert(name, Asset { mime, bytes });
    }
    Ok(result)
}

fn endpoint(addr: &str, allow_zero: bool) -> io::Result<SocketAddrV4> {
    addr.parse::<SocketAddrV4>()
        .ok()
        .filter(|a| {
            a.ip() == &Ipv4Addr::LOCALHOST
                && (allow_zero || a.port() != 0)
                && !matches!(a.port(), 8440 | 8441)
        })
        .ok_or_else(|| io::Error::other("expected an isolated 127.0.0.1 port"))
}

#[tokio::main(flavor = "current_thread")]
async fn main() -> io::Result<()> {
    let mut parent = None;
    let (mut token, mut version) = (None, None);
    let mut args = env::args().skip(1);
    let (mut listen, mut upstream, mut dir) = (None, None, None);
    while let Some(arg) = args.next() {
        let value = args
            .next()
            .ok_or_else(|| io::Error::other("missing argument"))?;
        match arg.as_str() {
            "--parent-pid" => parent = Some(value.parse::<u32>().map_err(io::Error::other)?),
            "--listen" => listen = Some(endpoint(&value, true)?),
            "--upstream" => upstream = Some(endpoint(&value, false)?),
            "--app-version" => version = Some(value),
            "--token-file" => token = Some(value),
            "--static" => dir = Some(value),
            _ => return Err(io::Error::other("unknown argument")),
        }
    }
    let (Some(listen), Some(upstream), Some(dir)) = (listen, upstream, dir) else {
        return Err(io::Error::other(
            "--listen, --upstream and --static required",
        ));
    };
    let assets = Arc::new(assets(Path::new(&dir))?);
    let commands = Channel::load(token, version)?.map(Arc::new);
    let listener = TcpListener::bind(listen).await?;
    let local = listener.local_addr()?;
    if local.port() == upstream.port() || matches!(local.port(), 8440 | 8441) {
        return Err(io::Error::other("port conflict"));
    }
    if let Some(pid) = parent {
        if pid < 2 || parent_pid()? != pid {
            return Err(io::Error::other("unexpected parent"));
        }
        tokio::spawn(async move {
            loop {
                tokio::time::sleep(Duration::from_millis(500)).await;
                if parent_pid().ok() != Some(pid) {
                    std::process::exit(0);
                }
            }
        });
    }
    println!("LISTEN {local}");
    io::stdout().flush()?;
    let limit = Arc::new(Semaphore::new(256));
    loop {
        let permit = limit.clone().acquire_owned().await.unwrap();
        let (socket, _) = listener.accept().await?;
        let assets = assets.clone();
        let commands = commands.clone();
        tokio::spawn(async move {
            let _permit = permit;
            let _ = serve(socket, upstream, assets, commands).await;
        });
    }
}

fn parent_pid() -> io::Result<u32> {
    std::fs::read_to_string("/proc/self/status")?
        .lines()
        .find_map(|line| line.strip_prefix("PPid:"))
        .and_then(|value| value.trim().parse().ok())
        .ok_or_else(|| io::Error::other("missing parent pid"))
}

async fn read_head(client: &mut TcpStream) -> io::Result<Vec<u8>> {
    let mut head = Vec::with_capacity(4096);
    let mut chunk = [0; 4096];
    loop {
        let previous = head.len();
        let count = client.read(&mut chunk).await?;
        if count == 0 {
            return Err(io::ErrorKind::UnexpectedEof.into());
        }
        head.extend_from_slice(&chunk[..count]);
        if let Some(index) = head[previous.saturating_sub(3)..]
            .windows(4)
            .position(|p| p == b"\r\n\r\n")
        {
            if previous.saturating_sub(3) + index + 4 <= HEADER_LIMIT {
                return Ok(head);
            }
        }
        if head.len() >= HEADER_LIMIT {
            return Err(io::ErrorKind::InvalidData.into());
        }
    }
}

fn route<'a>(data: &[u8], assets: &'a Assets) -> Result<Option<&'a Asset>, ()> {
    let mut fields = [httparse::EMPTY_HEADER; 128];
    let mut req = httparse::Request::new(&mut fields);
    if !req.parse(data).map_err(|_| ())?.is_complete() {
        return Err(());
    }
    let path = req.path.ok_or(())?;
    if !path.starts_with('/') || path.starts_with("//") || req.method == Some("CONNECT") {
        return Err(());
    }
    if req.method != Some("GET") {
        return Ok(None);
    }
    let name = path
        .split('?')
        .next()
        .and_then(|s| s.strip_prefix("/__adk/"));
    Ok(name.and_then(|name| assets.get(name)))
}

async fn reply(client: &mut TcpStream, status: &str, mime: &str, bytes: &[u8]) -> io::Result<()> {
    let headers = format!("HTTP/1.1 {status}\r\nContent-Type: {mime}; charset=utf-8\r\nContent-Length: {}\r\nCache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\nConnection: close\r\n\r\n", bytes.len());
    timeout(IO_TIMEOUT, async {
        client.write_all(headers.as_bytes()).await?;
        client.write_all(bytes).await
    })
    .await?
}

async fn pump(
    mut reader: impl AsyncRead + Unpin,
    mut writer: impl AsyncWrite + Unpin,
    active: &Mutex<Instant>,
) -> io::Result<()> {
    let mut bytes = [0; 16384];
    loop {
        let n = reader.read(&mut bytes).await?;
        if n == 0 {
            return Ok(());
        }
        *active.lock().unwrap() = Instant::now();
        let mut rest = &bytes[..n];
        while !rest.is_empty() {
            // May wait long: the browser stops reading while a download or video is paused.
            let sent = writer.write(rest).await?;
            if sent == 0 {
                return Err(io::ErrorKind::WriteZero.into());
            }
            *active.lock().unwrap() = Instant::now();
            rest = &rest[sent..];
        }
    }
}

/// Copy both ways until either side ends, or nothing moved in either direction for `IDLE`.
/// Streams such as SSE and downloads are silent in one direction for their whole life.
async fn relay(
    (client_read, client_write): (impl AsyncRead + Unpin, impl AsyncWrite + Unpin),
    (server_read, server_write): (impl AsyncRead + Unpin, impl AsyncWrite + Unpin),
) -> io::Result<()> {
    let active = Mutex::new(Instant::now());
    let idle = async {
        loop {
            let end = *active.lock().unwrap() + IDLE;
            if end <= Instant::now() {
                return;
            }
            sleep_until(end).await;
        }
    };
    // Match the one-request-per-connection browser contract of adk_proxy.py.
    // End both directions promptly on tab disconnect, including idle SSE streams.
    tokio::select! {
        result = pump(client_read, server_write, &active) => result,
        result = pump(server_read, client_write, &active) => result,
        () = idle => Err(io::ErrorKind::TimedOut.into()),
    }
}

async fn serve(
    mut client: TcpStream,
    upstream: SocketAddrV4,
    assets: Arc<Assets>,
    commands: Option<Arc<Channel>>,
) -> io::Result<()> {
    client.set_nodelay(true)?;
    let head = timeout(IO_TIMEOUT, read_head(&mut client)).await??;
    match route(&head, &assets) {
        Err(()) => {
            return reply(&mut client, "400 Bad Request", "text/plain", b"Bad request").await
        }
        Ok(Some(asset)) => return reply(&mut client, "200 OK", asset.mime, &asset.bytes).await,
        Ok(None) => {}
    }
    if let Some(channel) = commands {
        let mut fields = [httparse::EMPTY_HEADER; 128];
        let mut req = httparse::Request::new(&mut fields);
        let Ok(httparse::Status::Complete(n)) = req.parse(&head) else {
            return Err(io::ErrorKind::InvalidData.into());
        };
        if channel.handle(&mut client, &req, &head[n..]).await? {
            return Ok(());
        }
    }
    let Ok(Ok(mut server)) = timeout(Duration::from_secs(3), TcpStream::connect(upstream)).await
    else {
        return reply(
            &mut client,
            "502 Bad Gateway",
            "text/plain",
            b"Proxy unavailable",
        )
        .await;
    };
    server.set_nodelay(true)?;
    // Preserve the request line, Host, Origin, upgrade headers and any body bytes
    // already returned with the head. No retry of state-changing operations.
    timeout(IO_TIMEOUT, server.write_all(&head)).await??;
    drop(head);
    relay(client.split(), server.split()).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::{
        io::{duplex, split},
        time::sleep,
    };

    // These tests run on tokio's virtual clock, which skips the waiting.
    #[tokio::test(start_paused = true)]
    async fn one_way_streams_outlive_the_idle_limit() {
        let (mut browser, client) = duplex(64);
        let (server, mut upstream) = duplex(64);
        let task = tokio::spawn(relay(split(client), split(server)));
        for _ in 0..5 {
            sleep(IDLE / 2).await;
            upstream.write_all(b"event").await.unwrap();
            let mut got = [0; 5];
            browser.read_exact(&mut got).await.unwrap();
            assert_eq!(&got, b"event");
        }
        drop(upstream);
        assert!(task.await.unwrap().is_ok());
    }

    #[tokio::test(start_paused = true)]
    async fn a_paused_download_continues_later() {
        let (mut browser, client) = duplex(64);
        let (server, mut upstream) = duplex(64);
        let task = tokio::spawn(relay(split(client), split(server)));
        let sender = tokio::spawn(async move { upstream.write_all(&[7; 100_000]).await });
        sleep(IO_TIMEOUT * 20).await;
        let mut got = vec![];
        browser.read_to_end(&mut got).await.unwrap();
        assert!(got.len() == 100_000 && got.iter().all(|b| *b == 7));
        sender.await.unwrap().unwrap();
        assert!(task.await.unwrap().is_ok());
    }

    #[tokio::test(start_paused = true)]
    async fn connections_idle_in_both_directions_end() {
        let (_browser, client) = duplex(64);
        let (server, _upstream) = duplex(64);
        let start = Instant::now();
        let error = relay(split(client), split(server)).await.unwrap_err();
        assert_eq!(error.kind(), io::ErrorKind::TimedOut);
        assert_eq!(start.elapsed().as_secs(), IDLE.as_secs());
    }

    #[test]
    fn ports_are_local_and_isolated() {
        for addr in [
            "0.0.0.0:9001",
            "127.0.0.1:8440",
            "127.0.0.1:8441",
            "127.0.0.1:0",
            "192.168.0.1:9000",
        ] {
            assert!(endpoint(addr, false).is_err());
        }
        assert!(endpoint("127.0.0.1:0", true).is_ok());
    }

    #[test]
    fn only_named_static_gets_are_local() {
        let mut assets = Assets::new();
        assets.insert(
            "desktop.js",
            Asset {
                mime: "text/javascript",
                bytes: vec![],
            },
        );
        assert!(
            route(b"GET /__adk/desktop.js?v=1 HTTP/1.1\r\n\r\n", &assets)
                .unwrap()
                .is_some()
        );
        for request in [
            "POST /__adk/desktop.js",
            "GET /__adk/health",
            "GET /__adk/../desktop.js",
            "GET /__adk/chat",
        ] {
            assert!(
                route(format!("{request} HTTP/1.1\r\n\r\n").as_bytes(), &assets)
                    .unwrap()
                    .is_none()
            );
        }
        assert!(route(b"GET http://example.org/ HTTP/1.1\r\n\r\n", &assets).is_err());
    }
}
