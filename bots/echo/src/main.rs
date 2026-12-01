// author: kodeholic (powered by Claude)
//! 음성 에코 봇 — 데모 사이트 음성무전 방에 부르는 봇(앱 서버 `POST /bot` · context 202611/20261129a §5 ③).
//! 에코 데모(방문자마다 방 하나)의 봇은 이것이 아니라 서버의 봇 유닛 oxbotd 다(봇 방 `bot:"echo"` · context 202612/20261201a).
//! 한 프로세스가 여러 방을 맡는다. 방마다 oxpeer `Client` 하나(user_id 도 방마다 따로)를 같은 tokio 런타임에 돌린다.
//!   ★방마다 Client 를 따로 두는 까닭 — 반이중 마이크는 사용자당 하나이고 발언 방을 따라 옮겨 다닌다(SDK 정의서 「송신 소유」 ·
//!   연:RULE-FLR-PROC-PRESS 1). Client 하나로 여러 방에 들면 한 방에서 되돌려 주는 동안 다른 방은 기다려야 한다.
//! 제어는 loopback HTTP — 앱 서버가 부른다. 토큰은 앱 서버가 발급해 넘기므로(participant_type 2) 이 봇은 API 비밀을 모른다.
//!   POST /rooms  { base, room, user, token } → 들어가 반이중 오디오를 발행한 뒤 200 · 실패 502 · 이미 있음 409 · 가득 참 503
//!   GET  /rooms  → { rooms: [Status…], max }
//!   GET  /healthz → ok
//! 방을 나가는 때: 방문자가 나가고 `--grace` 가 지남 · 들어간 뒤 `--arrive` 안에 방문자가 안 옴 · `--max-stay` 가 참 · 접속이 닫힘.
//!
//! `--dump-dir` (로컬 진단) — 되울림마다 봇이 받은 말을 Ogg Opus 로 `<폴더>/<방>-<순번>.ogg` 에 남긴다(사람이 들어 보고 들어온 소리부터 나쁜지 가른다).
//!
//!   cargo run --release -- [--listen 127.0.0.1:5591] [--max-rooms 20] [--arrive 60] [--grace 5] [--max-stay 600] [--dump-dir 폴더]

mod ogg;
mod room;

use std::net::SocketAddr;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde::Deserialize;
use serde_json::json;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};

use room::{Board, Limits, Status, Ticket};

const USAGE: &str = "사용: oxlens-echo-bot [--listen 127.0.0.1:5591] [--max-rooms 20] [--arrive 초] [--grace 초] [--max-stay 초] [--dump-dir 폴더]";
const ENTER_TIMEOUT: Duration = Duration::from_secs(15);
const HEAD_MAX: usize = 8 * 1024;
const BODY_MAX: usize = 16 * 1024;

#[derive(Clone, Copy, Debug)]
struct Args {
    listen: SocketAddr,
    max_rooms: usize,
    lim: Limits,
}

fn parse(argv: Vec<String>) -> Result<Args, String> {
    let mut a = Args {
        listen: "127.0.0.1:5591".parse().map_err(|e| format!("{e}"))?,
        max_rooms: 20,
        lim: Limits { arrive: Duration::from_secs(60), grace: Duration::from_secs(5), max_stay: Duration::from_secs(600), max_hold: Duration::from_secs(35) },
    };
    let mut it = argv.into_iter();
    while let Some(k) = it.next() {
        let mut v = || it.next().ok_or_else(|| format!("{k} 값이 없다"));
        let secs = |s: String| s.parse::<u64>().map(Duration::from_secs).map_err(|_| format!("초는 정수: {s}"));
        match k.as_str() {
            "--listen" => a.listen = v()?.parse().map_err(|e| format!("--listen: {e}"))?,
            "--max-rooms" => a.max_rooms = v()?.parse().map_err(|_| "--max-rooms 는 정수".to_string())?,
            "--arrive" => a.lim.arrive = secs(v()?)?,
            "--grace" => a.lim.grace = secs(v()?)?,
            "--max-stay" => a.lim.max_stay = secs(v()?)?,
            "--dump-dir" => {
                let d = std::path::PathBuf::from(v()?);
                std::fs::create_dir_all(&d).map_err(|e| format!("--dump-dir {}: {e}", d.display()))?;
                let _ = room::DUMP_DIR.set(d);
            }
            _ => return Err(format!("모르는 인자 {k}")),
        }
    }
    if !a.listen.ip().is_loopback() {
        return Err("--listen 은 loopback 만 — 제어 API 는 인증이 없다".into());
    }
    Ok(a)
}

#[derive(Deserialize)]
struct EnterReq {
    base: String,
    room: String,
    user: String,
    token: String,
}

struct Reply {
    status: u16,
    body: serde_json::Value,
}

fn reply(status: u16, body: serde_json::Value) -> Reply {
    Reply { status, body }
}

async fn enter(a: Args, board: Board, body: &[u8]) -> Reply {
    let Ok(r) = serde_json::from_slice::<EnterReq>(body) else { return reply(400, json!({ "error": "body" })) };
    if r.room.is_empty() || r.user.is_empty() || r.token.is_empty() || !(r.base.starts_with("http://") || r.base.starts_with("https://")) {
        return reply(400, json!({ "error": "fields" }));
    }
    {
        let Ok(mut b) = board.lock() else { return reply(500, json!({ "error": "board" })) };
        if b.contains_key(&r.room) {
            return reply(409, json!({ "error": "exists" }));
        }
        if b.len() >= a.max_rooms {
            return reply(503, json!({ "error": "busy" }));
        }
        b.insert(
            r.room.clone(),
            Status { room: r.room.clone(), user: r.user.clone(), phase: "joining", visitor: false, echoes: 0, stay_ms: 0, last: None, since: Instant::now() },
        );
    }
    let t = Ticket { base: r.base, room: r.room, user: r.user, token: r.token };
    let res = match tokio::time::timeout(ENTER_TIMEOUT, room::enter(&t)).await {
        Ok(x) => x,
        Err(_) => Err("timeout".to_string()),
    };
    match res {
        Ok(live) => {
            eprintln!("[echo-bot] {} 들어감({})", t.room, t.user);
            tokio::spawn(room::run(t, live, a.lim, board));
            reply(200, json!({ "ok": true }))
        }
        Err(e) => {
            eprintln!("[echo-bot] {} 들어가지 못함 — {e}", t.room);
            if let Ok(mut b) = board.lock() {
                b.remove(&t.room);
            }
            reply(502, json!({ "error": "enter", "detail": e }))
        }
    }
}

fn list(a: Args, board: &Board) -> Reply {
    let rooms: Vec<Status> = board
        .lock()
        .map(|b| {
            b.values()
                .cloned()
                .map(|mut s| {
                    s.stay_ms = s.since.elapsed().as_millis() as u64;
                    s
                })
                .collect()
        })
        .unwrap_or_default();
    reply(200, json!({ "rooms": rooms, "max": a.max_rooms }))
}

/// HTTP/1.1 요청 하나를 읽는다 — 머리 · Content-Length 본문만(이 봇은 앱 서버만 부른다)
async fn read_request(s: &mut TcpStream) -> Option<(String, String, Vec<u8>)> {
    let mut buf = Vec::with_capacity(1024);
    let mut chunk = [0u8; 2048];
    let head_end = loop {
        if let Some(i) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            break i;
        }
        if buf.len() > HEAD_MAX {
            return None;
        }
        let n = s.read(&mut chunk).await.ok()?;
        if n == 0 {
            return None;
        }
        buf.extend_from_slice(&chunk[..n]);
    };
    let head = std::str::from_utf8(&buf[..head_end]).ok()?.to_string();
    let mut lines = head.split("\r\n");
    let mut first = lines.next()?.split(' ');
    let method = first.next()?.to_string();
    let path = first.next()?.to_string();
    let len = lines
        .filter_map(|l| l.split_once(':'))
        .find(|(k, _)| k.trim().eq_ignore_ascii_case("content-length"))
        .and_then(|(_, v)| v.trim().parse::<usize>().ok())
        .unwrap_or(0);
    if len > BODY_MAX {
        return None;
    }
    let mut body = buf[head_end + 4..].to_vec();
    while body.len() < len {
        let n = s.read(&mut chunk).await.ok()?;
        if n == 0 {
            return None;
        }
        body.extend_from_slice(&chunk[..n]);
    }
    body.truncate(len);
    Some((method, path, body))
}

async fn serve(mut s: TcpStream, a: Args, board: Board) {
    let r = match tokio::time::timeout(Duration::from_secs(5), read_request(&mut s)).await {
        Ok(Some((m, p, body))) => match (m.as_str(), p.as_str()) {
            ("POST", "/rooms") => enter(a, board, &body).await,
            ("GET", "/rooms") => list(a, &board),
            ("GET", "/healthz") => reply(200, json!({ "ok": true })),
            _ => reply(404, json!({ "error": "not found" })),
        },
        _ => reply(400, json!({ "error": "request" })),
    };
    let body = r.body.to_string();
    let reason = match r.status {
        200 => "OK",
        400 => "Bad Request",
        404 => "Not Found",
        409 => "Conflict",
        502 => "Bad Gateway",
        503 => "Service Unavailable",
        _ => "Internal Server Error",
    };
    let out = format!("HTTP/1.1 {} {reason}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", r.status, body.len());
    let _ = s.write_all(out.as_bytes()).await;
    let _ = s.shutdown().await;
}

#[tokio::main]
async fn main() {
    let a = match parse(std::env::args().skip(1).collect()) {
        Ok(a) => a,
        Err(e) => {
            eprintln!("{e}\n{USAGE}");
            std::process::exit(2);
        }
    };
    let listener = match TcpListener::bind(a.listen).await {
        Ok(l) => l,
        Err(e) => {
            eprintln!("[echo-bot] {} 에 못 연다 — {e}", a.listen);
            std::process::exit(1);
        }
    };
    let board: Board = Arc::new(Mutex::new(std::collections::BTreeMap::new()));
    eprintln!(
        "[echo-bot] 제어 http://{} · 방 상한 {} · 기다림 {:?} · 나간 뒤 {:?} · 머묾 상한 {:?}",
        a.listen, a.max_rooms, a.lim.arrive, a.lim.grace, a.lim.max_stay
    );
    loop {
        tokio::select! {
            r = listener.accept() => match r {
                Ok((s, _)) => { tokio::spawn(serve(s, a, board.clone())); }
                Err(e) => eprintln!("[echo-bot] accept: {e}"),
            },
            _ = tokio::signal::ctrl_c() => break,
        }
    }
    eprintln!("[echo-bot] 끝 — 남은 방 {}", board.lock().map(|b| b.len()).unwrap_or(0));
}

#[cfg(test)]
mod tests {
    use super::parse;

    fn argv(s: &str) -> Vec<String> {
        s.split_whitespace().map(str::to_string).collect()
    }

    #[test]
    fn args_refuse_unknown_and_non_loopback() {
        let a = parse(argv("--max-rooms 3 --arrive 10 --grace 2 --max-stay 30")).expect("아는 인자");
        assert_eq!((a.max_rooms, a.lim.arrive.as_secs(), a.lim.grace.as_secs(), a.lim.max_stay.as_secs()), (3, 10, 2, 30));
        assert!(parse(argv("--foo 1")).is_err());
        assert!(parse(argv("--listen 0.0.0.0:5591")).is_err());
        assert!(parse(argv("--arrive x")).is_err());
    }
}
