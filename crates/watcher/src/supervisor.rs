//! Process lifecycle. One thread owns the child, so restarts and stopping cannot race.

use crate::{Down, Update};
use adk_core::{parse_line, Event};
use std::{
    collections::VecDeque,
    io::{self, BufRead, BufReader, Read, Write},
    process::Child,
    sync::{
        mpsc::{Receiver, RecvTimeoutError, Sender},
        Arc,
    },
    thread,
    time::{Duration, Instant},
};

#[derive(Debug, Clone, Copy)]
pub struct Timing {
    /// First delay before a restart. Doubles up to `retry_max` until a snapshot arrives.
    pub retry_min: Duration,
    pub retry_max: Duration,
    /// Restart after this long without a stdout record.
    pub stall: Duration,
}

impl Timing {
    /// The legacy desktop's values. A slow `agent-deck list` may take 60 seconds, and
    /// starting the web UI about 30.
    pub fn for_poll(poll_secs: u32) -> Self {
        Self {
            retry_min: Duration::from_secs(3),
            retry_max: Duration::from_secs(60),
            stall: Duration::from_secs(u64::from(poll_secs) * 10).max(Duration::from_secs(120)),
        }
    }

    fn next_retry(&self, previous: Option<Duration>) -> Duration {
        previous.map_or(self.retry_min, |d| d.saturating_mul(2).min(self.retry_max))
    }
}

pub enum Message {
    Stop,
    /// Output of one child, tagged so that leftovers of an earlier child are ignored.
    Output(u64, Output),
}

pub enum Output {
    Stdout(String),
    Stderr(String),
    StdoutEof,
    StderrEof,
}

/// The latest free-form messages. wsl.exe spreads one error over several lines.
#[derive(Default)]
struct Detail(VecDeque<String>);

impl Detail {
    fn push(&mut self, text: &str) {
        if self.0.back().is_some_and(|last| last == text) {
            return;
        }
        if self.0.len() == 3 {
            self.0.pop_front();
        }
        self.0.push_back(excerpt(text));
    }

    fn text(self) -> String {
        Vec::from(self.0).join("；")
    }
}

/// Enough of a line to diagnose it, without copying a whole snapshot into a log.
fn excerpt(line: &str) -> String {
    line.chars().take(300).collect()
}

/// Kills the child however the supervisor leaves the scope.
struct Running(Child);

impl Drop for Running {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

pub fn run(
    script: Arc<str>,
    timing: Timing,
    mut spawn: impl FnMut() -> io::Result<Child>,
    sender: Sender<Message>,
    messages: Receiver<Message>,
    updates: Sender<Update>,
) {
    let mut retry = None;
    for id in 0.. {
        let down = match spawn() {
            Ok(child) => {
                let child = attach(child, id, &script, &sender);
                match watch(child, id, timing.stall, &messages, &updates, &mut retry) {
                    Some(down) => down,
                    None => return,
                }
            }
            Err(error) => Down::StartFailed(error.to_string()),
        };
        let _ = updates.send(Update::Down(down));

        let delay = timing.next_retry(retry);
        retry = Some(delay);
        let wake = Instant::now() + delay;
        loop {
            match messages.recv_timeout(wake.saturating_duration_since(Instant::now())) {
                Ok(Message::Output(..)) => {}
                Err(RecvTimeoutError::Timeout) => break,
                Ok(Message::Stop) | Err(RecvTimeoutError::Disconnected) => return,
            }
        }
    }
}

/// Pump the pipes on their own threads: the script is larger than a pipe buffer, and a
/// silent child must not block the supervisor. The threads end with the child's pipes.
fn attach(mut child: Child, id: u64, script: &Arc<str>, sender: &Sender<Message>) -> Running {
    if let Some(mut stdin) = child.stdin.take() {
        let script = script.clone();
        thread::spawn(move || {
            // If this fails the child has gone away, which the readers report.
            let _ = stdin.write_all(script.as_bytes());
        });
    }
    if let Some(stdout) = child.stdout.take() {
        let sender = sender.clone();
        thread::spawn(move || {
            read_lines(stdout, |line| {
                let _ = sender.send(Message::Output(id, Output::Stdout(line)));
            });
            let _ = sender.send(Message::Output(id, Output::StdoutEof));
        });
    }
    if let Some(stderr) = child.stderr.take() {
        let sender = sender.clone();
        thread::spawn(move || {
            read_lines(stderr, |line| {
                let _ = sender.send(Message::Output(id, Output::Stderr(line)));
            });
            let _ = sender.send(Message::Output(id, Output::StderrEof));
        });
    }
    Running(child)
}

/// Split at newline bytes and decode afterwards, so bad UTF-8 cannot end the stream.
fn read_lines(source: impl Read, mut emit: impl FnMut(String)) {
    let mut source = BufReader::new(source);
    let mut bytes = Vec::new();
    while matches!(source.read_until(b'\n', &mut bytes), Ok(n) if n > 0) {
        let text = String::from_utf8_lossy(&bytes).replace('\0', "");
        let line = text.trim_end_matches(['\r', '\n']);
        if !line.trim().is_empty() {
            emit(line.to_owned());
        }
        bytes.clear();
    }
}

/// Forward output until the child is lost. None means the watcher was asked to stop.
fn watch(
    mut child: Running,
    id: u64,
    stall: Duration,
    messages: &Receiver<Message>,
    updates: &Sender<Update>,
    retry: &mut Option<Duration>,
) -> Option<Down> {
    let mut last_record = Instant::now();
    let mut detail = Detail::default();
    let mut reported = None;
    let mut stderr_done = false;
    let mut draining: Option<Instant> = None;
    loop {
        // stdout closes first on some failures. Wait for stderr and the process
        // together, keeping Stop interruptible even if a descendant holds a pipe.
        let wait = if let Some(deadline) = draining {
            let remaining = deadline.saturating_duration_since(Instant::now());
            let status = child.0.try_wait().ok().flatten();
            if remaining.is_zero() || (stderr_done && status.is_some()) {
                return Some(Down::Exited {
                    code: status.and_then(|s| s.code()),
                    detail: detail.text(),
                    reported,
                });
            }
            remaining.min(Duration::from_millis(25))
        } else {
            stall.saturating_sub(last_record.elapsed())
        };
        let output = match messages.recv_timeout(wait) {
            Ok(Message::Output(from, output)) if from == id => output,
            Ok(Message::Output(..)) => continue,
            Err(RecvTimeoutError::Timeout) if draining.is_some() => continue,
            Err(RecvTimeoutError::Timeout) => return Some(Down::Stalled(stall)),
            Ok(Message::Stop) | Err(RecvTimeoutError::Disconnected) => return None,
        };
        let update = match output {
            Output::Stdout(line) => {
                last_record = Instant::now();
                match parse_line(&line) {
                    Ok(event) => {
                        match &event {
                            Event::Snapshot(_) => {
                                *retry = None;
                                reported = None;
                                // Messages from before a healthy record explain nothing.
                                detail = Detail::default();
                            }
                            Event::Error(reason) => reported = Some(reason.clone()),
                            Event::Log(text) => detail.push(text),
                            _ => {}
                        }
                        Update::Event(event)
                    }
                    Err(error) => Update::Invalid {
                        error,
                        line: excerpt(&line),
                    },
                }
            }
            Output::Stderr(line) => {
                detail.push(&line);
                Update::Stderr(line)
            }
            Output::StdoutEof => {
                draining = Some(Instant::now() + Duration::from_secs(2));
                continue;
            }
            Output::StderrEof => {
                stderr_done = true;
                continue;
            }
        };
        let _ = updates.send(update);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn retry_delay_doubles_up_to_the_limit() {
        let timing = Timing::for_poll(3);
        let mut delay = None;
        let mut seconds = Vec::new();
        for _ in 0..7 {
            delay = Some(timing.next_retry(delay));
            seconds.push(delay.unwrap().as_secs());
        }
        assert_eq!(seconds, [3, 6, 12, 24, 48, 60, 60]);
    }

    #[test]
    fn stall_limit_grows_with_the_poll_interval() {
        assert_eq!(Timing::for_poll(3).stall.as_secs(), 120);
        assert_eq!(Timing::for_poll(30).stall.as_secs(), 300);
    }

    #[test]
    fn reads_lines_despite_invalid_utf8_and_missing_final_newline() {
        let mut lines = Vec::new();
        read_lines(&b"a\r\n\n \nb\xff\nW\0S\0L\0\nend"[..], |l| lines.push(l));
        assert_eq!(lines, ["a", "b\u{fffd}", "WSL", "end"]);
    }

    #[test]
    fn detail_keeps_the_last_three_distinct_messages() {
        let mut detail = Detail::default();
        for text in ["old", "a", "a", "b", &"長".repeat(400)] {
            detail.push(text);
        }
        assert_eq!(detail.text(), format!("a；b；{}", "長".repeat(300)));
        assert_eq!(Detail::default().text(), "");
    }

    #[cfg(windows)]
    #[test]
    fn only_a_current_snapshot_resets_backoff() {
        use std::sync::mpsc::channel;
        for (generation, line, resets) in [
            (1, "OK []", false),
            (2, "ERR timeout", false),
            (2, "OK []", true),
        ] {
            let (tx, rx) = channel();
            let (updates, _receiver) = channel();
            let child = Running(
                std::process::Command::new("cmd.exe")
                    .args(["/d", "/c", "exit 0"])
                    .spawn()
                    .unwrap(),
            );
            tx.send(Message::Output(generation, Output::Stdout(line.into())))
                .unwrap();
            tx.send(Message::Stop).unwrap();
            let mut retry = Some(Duration::from_secs(60));
            assert_eq!(
                watch(child, 2, Duration::from_secs(1), &rx, &updates, &mut retry),
                None
            );
            assert_eq!(retry.is_none(), resets);
        }
    }
}
