// author: kodeholic (powered by Claude)
//! 봇이 든 방 하나의 일생 — 들어가기 · 방문자 기다리기 · 되울리기 · 나가기.
//! 되울림은 oxpeer 예제 `agent_echo --mode echo` 와 같은 API 길이다(받아 두기 → 화자가 놓으면 발언권 누르기 → 허가 사이에 되돌려 말하기 → 놓기).
//! 다른 점: 받은 패킷의 RTP 시각 차로 간격을 되살린다(브라우저 무전 프로필은 DTX 라 침묵 구간의 패킷 간격이 20ms 가 아니다) · 패딩만 든 패킷은 oxpeer 가 앱에 넘기지 않는다(SDK:RULE-PLAT-SERVER) ·
//! 방문자가 나가면 · 끝내 안 오면 · 상한 시간이 차면 스스로 나간다.

use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use bytes::Bytes;
use oxpeer::{Client, Config, Duplex, Event, Events, Frames, Kind, LocalTrack, Media, OutFrame, TrackSpec};
use serde::Serialize;

/// 봇 한 프로세스가 지키는 시간 상한 — 기동 인자로 바꾼다
#[derive(Clone, Copy, Debug)]
pub struct Limits {
    /// 들어간 뒤 방문자가 이 안에 안 오면 나간다
    pub arrive: Duration,
    /// 방문자가 나간 뒤(명단에서 빠진 뒤) 이만큼 지나도 안 돌아오면 나간다 — 잠깐 끊겼다 다시 붙는 것을 기다린다
    pub grace: Duration,
    /// 한 방에 머무는 최대 시간
    pub max_stay: Duration,
    /// 한 번에 받아 둘 발언 길이 상한(서버 발언 상한 30s 보다 조금 길게)
    pub max_hold: Duration,
}

/// 앱 서버가 넘기는 입장 재료
#[derive(Clone, Debug)]
pub struct Ticket {
    pub base: String,
    pub room: String,
    pub user: String,
    pub token: String,
}

/// 제어 API `GET /rooms` 가 보이는 방 하나의 지금 값
#[derive(Clone, Debug, Serialize)]
pub struct Status {
    pub room: String,
    pub user: String,
    pub phase: &'static str,
    pub visitor: bool,
    pub echoes: u32,
    pub stay_ms: u64,
    /// 마지막 되울림의 수치(받은 것 · 늦게 와서 못 담은 것 · 보낸 것) — 잘림을 잴 때 본다
    pub last: Option<EchoStat>,
    #[serde(skip)]
    pub since: Instant,
}

/// 되울림 한 번의 수치 — 길이는 RTP 시각 범위(마지막 패킷 한 프레임 포함 · ms)
#[derive(Clone, Debug, Default, Serialize)]
pub struct EchoStat {
    /// 화자가 말하는 동안 받아 둔 패킷 · 그 길이
    pub heard: u32,
    pub heard_ms: u64,
    /// 화자가 놓은 사건 뒤에 도착해 담지 못한 같은 화자의 패킷 · 그 길이(다음 되울림 전까지 센다)
    pub late: u32,
    pub late_ms: u64,
    /// 송신 시계에 넣은 프레임 · 실제로 나간 프레임 · 게이트에 막힌 프레임(oxpeer Stats 차)
    pub written: u32,
    pub sent: u64,
    pub gated: u64,
    /// 다 넣은 뒤 놓기까지(drain) ms
    pub drain_ms: u64,
    /// 받아 둔 패킷 중 RTP 시각이 앞 패킷보다 크지 않은 것(같거나 역행) — (순번 · 앞과의 차 ms · seq · 페이로드 바이트) 앞 8개
    pub odd: Vec<(u32, i64, u16, usize)>,
    /// 송신 시계에 넘긴 프레임 간격(계획) 분포 ms — ★실제 소켓 송신 시각은 oxpeer 가 앱에 주지 않아 못 잰다
    pub plan: Option<Plan>,
    /// 로컬 진단 — 받은 말을 남긴 Ogg 파일
    pub ogg: Option<String>,
}

#[derive(Clone, Debug, Default, Serialize)]
pub struct Plan {
    pub p50: u64,
    pub p95: u64,
    pub max: u64,
    pub over40: u32,
}

fn plan_of(packets: &[Heard]) -> Option<Plan> {
    let mut ms: Vec<u64> = gaps(packets).iter().map(|d| d.as_millis() as u64).collect();
    if ms.is_empty() {
        return None;
    }
    ms.sort_unstable();
    let at = |p: usize| ms[(ms.len() * p / 100).min(ms.len() - 1)];
    Some(Plan { p50: at(50), p95: at(95), max: ms[ms.len() - 1], over40: ms.iter().filter(|&&x| x > 40).count() as u32 })
}

/// 받은 말 → `<폴더>/<방>-<순번>.ogg` — 진단 판에서만
fn dump(room: &str, n: u32, packets: &[Heard]) -> Option<String> {
    let dir = DUMP_DIR.get()?;
    let path = dir.join(format!("{room}-{n:03}.ogg"));
    let list: Vec<(u32, &[u8])> = packets.iter().map(|h| (h.ts, h.payload.as_ref())).collect();
    match crate::ogg::write(&path, &list, n) {
        Ok(()) => Some(path.display().to_string()),
        Err(e) => {
            eprintln!("[echo-bot] {} Ogg 못 남김 — {e}", path.display());
            None
        }
    }
}

fn span_ms(first: u32, last: u32) -> u64 {
    let ticks = last.wrapping_sub(first);
    if ticks > u32::MAX / 2 { 0 } else { u64::from(ticks / OPUS_RATE_PER_MS) + FRAME.as_millis() as u64 }
}

pub type Board = Arc<Mutex<std::collections::BTreeMap<String, Status>>>;

/// 로컬 진단 — 되울림마다 받은 말을 Ogg 로 남길 폴더(`--dump-dir`)
pub static DUMP_DIR: std::sync::OnceLock<std::path::PathBuf> = std::sync::OnceLock::new();

const OPUS_RATE_PER_MS: u32 = 48;
const FRAME: Duration = Duration::from_millis(20);
/// 되살린 패킷 간격의 상한 — 서버 T1(RTP 끊김 회수 4s)보다 충분히 짧게
const MAX_GAP: Duration = Duration::from_millis(1_000);
const PRESS_WAIT: Duration = Duration::from_secs(5);
/// 되울림 끝에 붙이는 무음 프레임 — Opus 20ms CELT 무음(TOC 0xF8 · 0xFF 0xFE) 다섯 개.
/// 까닭(실측 · 20261129 부장님 Android Chrome 판): 스트림이 말 도중 뚝 끊기면 듣는 쪽 NetEQ 가 마지막 소리를 늘여 메운다 — 끝난 뒤 1초 안에 소리 있는 메움 160~530ms(코맹맹이 꼬리).
/// 무음으로 끝나면 메움도 무음이다. 선례: Discord 음성 봇 규약 「멈추기 전 무음 다섯 프레임(0xF8 0xFF 0xFE) — 원치 않는 Opus 보간을 막는다」
/// ★맨 끝에 DTX 표지 하나(TOC 한 바이트 0xF8 — 프레임 길이 0 · RFC 6716 §3.2.1)를 더 보낸다 — 무음 다섯만이면 마지막 디코딩이 말소리 프레임이라 듣는 쪽 NetEQ 가 끊긴 뒤를 손실 메움으로 세어 「소리 있는 메움」 27~35ms 가 남는다.
/// 표지가 있으면 끊긴 뒤를 디코더의 편안한 잡음으로 채운다(RFC 7587 §3.1.3) — 에코 봇 방의 봇 유닛 oxbotd 와 같은 끝맺음(정:IMPL-OPS-BOT-UNIT 「에코 — 음성」 · context 202612/20261201a J69 · J70)
const TAIL_SILENCE: [u8; 3] = [0xF8, 0xFF, 0xFE];
pub const TAIL_SILENCE_FRAMES: usize = 5;
const TAIL_DTX: [u8; 1] = [0xF8];
pub const TAIL: [&[u8]; TAIL_SILENCE_FRAMES + 1] = [&TAIL_SILENCE, &TAIL_SILENCE, &TAIL_SILENCE, &TAIL_SILENCE, &TAIL_SILENCE, &TAIL_DTX];
/// RFC 6464 음량 — 127 = 무음
const SILENT_LEVEL: u8 = 127;

pub struct Live {
    client: Client,
    events: Events,
    media: Media,
    _frames: Frames,
    track: LocalTrack,
}

/// 들어가서 반이중 오디오를 발행하기까지 — 끝나면 방이 봇을 안다(앱 서버는 이 뒤에 방문자에게 토큰을 준다)
pub async fn enter(t: &Ticket) -> Result<Live, String> {
    let (client, events, media, frames) = Client::create(Config::new(&t.base, &t.token)).map_err(|e| format!("create: {e}"))?;
    let r = async {
        client.connect().await.map_err(|e| format!("connect: {e}"))?;
        client.join_speaking(&t.room).await.map_err(|e| format!("join: {e}"))?;
        client.publish(&t.room, TrackSpec { kind: Kind::Audio, duplex: Duplex::Half, simulcast: false }).await.map_err(|e| format!("publish: {e}"))
    }
    .await;
    match r {
        Ok(track) => Ok(Live { client, events, media, _frames: frames, track }),
        Err(e) => {
            client.close().await;
            Err(e)
        }
    }
}

fn set(board: &Board, room: &str, f: impl FnOnce(&mut Status)) {
    if let Ok(mut b) = board.lock()
        && let Some(s) = b.get_mut(room)
    {
        f(s);
        s.stay_ms = s.since.elapsed().as_millis() as u64;
    }
}

/// 들은 패킷 하나 — 페이로드와 RTP 시각(간격을 되살릴 재료)
struct Heard {
    ts: u32,
    seq: u16,
    payload: Bytes,
}

/// 받은 패킷 간격을 RTP 시각 차로 되살린다 — 0 · 역행 · 지나친 공백은 한 프레임 · 상한으로
fn gaps(heard: &[Heard]) -> Vec<Duration> {
    let mut out = Vec::with_capacity(heard.len());
    for (i, h) in heard.iter().enumerate() {
        let d = match heard.get(i + 1) {
            Some(n) => {
                let ticks = n.ts.wrapping_sub(h.ts);
                if ticks == 0 || ticks > u32::MAX / 2 { FRAME } else { Duration::from_millis(u64::from(ticks / OPUS_RATE_PER_MS)).clamp(FRAME, MAX_GAP) }
            }
            None => FRAME,
        };
        out.push(d);
    }
    out
}

/// 왜 나갔나 — 봇 로그 한 줄
enum End {
    NoVisitor,
    VisitorLeft,
    MaxStay,
    Closed(String),
    Forced(String),
}

impl std::fmt::Display for End {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            End::NoVisitor => f.write_str("방문자가 오지 않음"),
            End::VisitorLeft => f.write_str("방문자가 나감"),
            End::MaxStay => f.write_str("머묾 상한"),
            End::Closed(why) => write!(f, "접속 닫힘({why})"),
            End::Forced(cause) => write!(f, "퇴장당함({cause})"),
        }
    }
}

/// 방 하나의 지금 사정 — 사건 하나를 받아 다음을 정한다
struct State {
    me: String,
    room: String,
    lim: Limits,
    board: Board,
    seen: bool,
    absent_since: Option<tokio::time::Instant>,
    speaker: Option<String>,
    heard: Vec<Heard>,
    held: Duration,
    echoes: u32,
    /// 마지막 되울림 뒤 늦게 온 패킷(첫 · 마지막 RTP 시각 · 수)
    late: Option<(u32, u32, u32)>,
}

/// 사건 하나의 결과 — 그대로 · 되울릴 차례 · 나가기
enum Next {
    Stay,
    Echo(Vec<Heard>),
    Leave(End),
}

impl State {
    fn on_event(&mut self, e: Event) -> Next {
        match e {
            Event::Participants { room, participants } if room == self.room => {
                let present = participants.iter().any(|m| m.user_id != self.me);
                if present {
                    self.seen = true;
                    self.absent_since = None;
                } else if self.absent_since.is_none() {
                    self.absent_since = Some(tokio::time::Instant::now());
                }
                set(&self.board, &self.room, |s| {
                    s.visitor = present;
                    if s.phase == "waiting" && present {
                        s.phase = "listening";
                    }
                });
                Next::Stay
            }
            Event::Speaker { room, user_id } if room == self.room => {
                let was = self.speaker.take();
                self.speaker = user_id.filter(|u| *u != self.me);
                if self.speaker.is_some() && was.is_none() {
                    self.late = None;
                }
                if self.speaker.is_none() && was.is_some() && !self.heard.is_empty() {
                    self.held = Duration::ZERO;
                    return Next::Echo(std::mem::take(&mut self.heard));
                }
                Next::Stay
            }
            Event::Forced { room, cause } if room == self.room => Next::Leave(End::Forced(cause)),
            Event::Left { room } if room == self.room => Next::Leave(End::Closed("left".into())),
            Event::Closed { name, .. } => Next::Leave(End::Closed(name)),
            Event::TokenRequired => Next::Leave(End::Closed("token".into())),
            _ => Next::Stay,
        }
    }

    /// 무전 슬롯 오디오(주인 없음)만 · 남이 말하는 동안만 · 출처가 남인 패킷만(출처 없는 서버 패딩은 담지 않는다)
    fn on_media(&mut self, p: oxpeer::MediaPacket) {
        let from_other = p.source.as_ref().is_some_and(|s| s.user_id.as_deref() != Some(self.me.as_str()));
        if p.room != self.room || p.kind != "audio" || p.user_id.is_some() || !from_other {
            return;
        }
        if self.speaker.is_none() {
            let l = self.late.get_or_insert((p.timestamp, p.timestamp, 0));
            l.1 = p.timestamp;
            l.2 += 1;
            return;
        }
        if self.held >= self.lim.max_hold {
            return;
        }
        if let Some(last) = self.heard.last() {
            let ticks = p.timestamp.wrapping_sub(last.ts);
            if ticks < u32::MAX / 2 {
                self.held += Duration::from_millis(u64::from(ticks / OPUS_RATE_PER_MS)).min(MAX_GAP);
            }
        }
        self.heard.push(Heard { ts: p.timestamp, seq: p.sequence, payload: p.payload });
    }

    /// 방문자를 기다리는 시한 — 처음엔 `arrive` · 한 번 왔다 나간 뒤엔 `grace`
    fn timed_out(&self) -> Option<End> {
        let since = self.absent_since?;
        if self.seen { (since.elapsed() >= self.lim.grace).then_some(End::VisitorLeft) } else { (since.elapsed() >= self.lim.arrive).then_some(End::NoVisitor) }
    }
}

/// 방 하나의 나머지 일생 — 끝나면 방을 나가고 접속을 닫고 게시판에서 지운다
pub async fn run(t: Ticket, live: Live, lim: Limits, board: Board) {
    let Live { client, mut events, mut media, _frames, track } = live;
    let start = tokio::time::Instant::now();
    let stay_end = start + lim.max_stay;
    let mut st = State {
        me: t.user.clone(),
        room: t.room.clone(),
        lim,
        board: board.clone(),
        seen: false,
        absent_since: Some(start),
        speaker: None,
        heard: Vec::new(),
        held: Duration::ZERO,
        echoes: 0,
        late: None,
    };
    // 되울리는 동안(발언권을 기다리는 동안) 받은 다른 사건 — 버리지 않고 돌아와서 차례로 본다
    let mut deferred: std::collections::VecDeque<Event> = std::collections::VecDeque::new();
    let mut tick = tokio::time::interval(Duration::from_millis(500));
    set(&board, &st.room, |s| s.phase = "waiting");
    let end = 'life: loop {
        let next = if let Some(e) = deferred.pop_front() {
            st.on_event(e)
        } else {
            tokio::select! {
                _ = tokio::time::sleep_until(stay_end) => Next::Leave(End::MaxStay),
                _ = tick.tick() => {
                    if let Some((a, b, n)) = st.late {
                        set(&board, &st.room, |s| if let Some(l) = s.last.as_mut() { l.late = n; l.late_ms = span_ms(a, b); });
                    }
                    st.timed_out().map_or(Next::Stay, Next::Leave)
                }
                e = events.next() => match e {
                    Some(e) => st.on_event(e),
                    None => Next::Leave(End::Closed("events".into())),
                },
                p = media.next() => match p {
                    Some(p) => { st.on_media(p); Next::Stay }
                    None => Next::Leave(End::Closed("media".into())),
                },
            }
        };
        match next {
            Next::Stay => {}
            Next::Leave(end) => break 'life end,
            Next::Echo(packets) => {
                set(&board, &st.room, |s| s.phase = "echoing");
                let before = client.stats().await;
                let (written, drain_ms) = echo_back(&client, &mut events, &mut deferred, &track, &st.room, &packets).await;
                let after = client.stats().await;
                st.echoes += 1;
                let stat = EchoStat {
                    heard: packets.len() as u32,
                    heard_ms: match (packets.first(), packets.last()) {
                        (Some(a), Some(b)) => span_ms(a.ts, b.ts),
                        _ => 0,
                    },
                    written: written as u32,
                    sent: after.frames_sent - before.frames_sent,
                    gated: after.frames_gated - before.frames_gated,
                    drain_ms,
                    odd: packets
                        .windows(2)
                        .enumerate()
                        .filter_map(|(i, w)| {
                            let d = w[1].ts.wrapping_sub(w[0].ts);
                            (d == 0 || d > u32::MAX / 2)
                                .then(|| ((i + 1) as u32, i64::from(d as i32) / i64::from(OPUS_RATE_PER_MS), w[1].seq, w[1].payload.len()))
                        })
                        .take(8)
                        .collect(),
                    plan: plan_of(&packets),
                    ogg: dump(&st.room, st.echoes, &packets),
                    ..EchoStat::default()
                };
                eprintln!("[echo-bot] {} 되울림 {} — {stat:?}", st.room, st.echoes);
                let n = st.echoes;
                set(&board, &st.room, |s| {
                    s.phase = "listening";
                    s.echoes = n;
                    s.last = Some(stat);
                });
            }
        }
    };
    eprintln!("[echo-bot] {} 나감 — {end} · 되울림 {} · 머문 {} s", st.room, st.echoes, start.elapsed().as_secs());
    track.unpublish();
    let _ = tokio::time::timeout(Duration::from_secs(3), client.leave(&st.room)).await;
    client.close().await;
    if let Ok(mut b) = board.lock() {
        b.remove(&st.room);
    }
}

/// 누르고 허가를 기다려 받은 것을 그 간격대로 말하고 놓는다 — 보낸 패킷 수
async fn echo_back(
    client: &Client,
    events: &mut Events,
    deferred: &mut std::collections::VecDeque<Event>,
    track: &LocalTrack,
    room: &str,
    packets: &[Heard],
) -> (usize, u64) {
    if !press_and_wait(client, events, deferred, room).await {
        let _ = client.ptt_release(room).await;
        return (0, 0);
    }
    let mut sent = 0usize;
    for (h, d) in packets.iter().zip(gaps(packets)) {
        if track.write(OutFrame { data: h.payload.clone(), duration: d, keyframe: true, audio_level: None }).await.is_err() {
            break;
        }
        sent += 1;
    }
    for b in TAIL {
        let f = OutFrame { data: Bytes::from_static(b), duration: FRAME, keyframe: true, audio_level: Some(SILENT_LEVEL) };
        if track.write(f).await.is_err() {
            break;
        }
    }
    // 송신 시계가 통에 쌓인 것을 다 내보낸 뒤 놓는다
    let t = Instant::now();
    track.drain().await;
    let drain_ms = t.elapsed().as_millis() as u64;
    let _ = client.ptt_release(room).await;
    (sent, drain_ms)
}

/// 누르고 허가 · 거절 · 시한을 기다린다 — 그사이 온 발언권 밖 사건은 `deferred` 에 둔다
async fn press_and_wait(client: &Client, events: &mut Events, deferred: &mut std::collections::VecDeque<Event>, room: &str) -> bool {
    if client.ptt_press(room, 0).await.is_err() {
        return false;
    }
    let deadline = tokio::time::sleep(PRESS_WAIT);
    tokio::pin!(deadline);
    loop {
        tokio::select! {
            _ = &mut deadline => return false,
            e = events.next() => match e {
                Some(Event::Ptt { room: r, event, .. }) if r == room => match event.as_str() {
                    "granted" => return true,
                    "denied" | "revoked" => return false,
                    _ => {}
                },
                Some(e @ Event::Closed { .. }) => {
                    deferred.push_back(e);
                    return false;
                }
                Some(e) => deferred.push_back(e),
                None => return false,
            },
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn h(ts: u32) -> Heard {
        Heard { ts, seq: 0, payload: Bytes::new() }
    }

    #[test]
    fn gaps_follow_rtp_time_with_floor_and_cap() {
        // 20ms · DTX 400ms · 같은 시각 · 역행 · 5초 공백 · 마지막
        let g = gaps(&[h(0), h(960), h(960 + 19_200), h(960 + 19_200), h(100), h(100 + 240_000), h(100 + 240_000 + 960)]);
        let ms: Vec<u128> = g.iter().map(Duration::as_millis).collect();
        assert_eq!(ms, vec![20, 400, 20, 20, 1_000, 20, 20]);
    }

    #[test]
    fn the_ending_is_five_silences_and_one_dtx_marker() {
        let sizes: Vec<usize> = TAIL.iter().map(|b| b.len()).collect();
        assert_eq!(sizes, vec![3, 3, 3, 3, 3, 1], "oxbotd echo.rs TAIL 과 같은 끝맺음 — Opus 무음 다섯 · DTX 표지(TOC 한 바이트) 하나");
        assert!(TAIL[..5].iter().all(|b| *b == [0xF8, 0xFF, 0xFE]) && TAIL[5] == [0xF8]);
    }

    #[test]
    fn gaps_wrap_around_u32() {
        let g = gaps(&[h(u32::MAX - 479), h(480)]);
        assert_eq!(g[0], Duration::from_millis(20));
    }
}
