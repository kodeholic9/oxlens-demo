// author: kodeholic (powered by Claude)
//! 받아 둔 Opus 패킷 → Ogg Opus 파일(RFC 7845) — 로컬 진단(`--dump-dir`)에서 되울림마다 「봇이 들은 그대로」를 사람이 들어 보게 남긴다.
//! 쪽(page) 하나에 패킷 하나 · granule 은 TOC 가 말하는 길이의 누계(48kHz) · RTP 시각이 패킷 길이보다 더 뛴 곳(DTX 쉼)은
//! 같은 설정의 빈 프레임(TOC 한 바이트 — 디코더가 메움 · 편안한 잡음으로 채운다)으로 그 길이만큼 메워 원래 시간 흐름을 지킨다.

use std::io::Write;
use std::path::Path;

/// 48kHz 표본 수 — TOC 설정의 프레임 길이(RFC 6716 §3.1)
fn frame_samples(config: u8) -> u32 {
    match config {
        0..=11 => [480, 960, 1920, 2880][usize::from(config % 4)],
        12..=15 => [480, 960][usize::from(config % 2)],
        _ => [120, 240, 480, 960][usize::from(config % 4)],
    }
}

/// 패킷 하나의 길이(48kHz 표본) — 빈 패킷은 0
pub fn packet_samples(p: &[u8]) -> u32 {
    let Some(&toc) = p.first() else { return 0 };
    let frames = match toc & 3 {
        0 => 1,
        1 | 2 => 2,
        _ => p.get(1).map_or(0, |b| u32::from(b & 0x3f)),
    };
    frames * frame_samples(toc >> 3)
}

fn crc_table() -> [u32; 256] {
    let mut t = [0u32; 256];
    for (i, e) in t.iter_mut().enumerate() {
        let mut r = (i as u32) << 24;
        for _ in 0..8 {
            r = if r & 0x8000_0000 != 0 { (r << 1) ^ 0x04c1_1db7 } else { r << 1 };
        }
        *e = r;
    }
    t
}

fn crc(table: &[u32; 256], data: &[u8]) -> u32 {
    data.iter().fold(0u32, |c, &b| (c << 8) ^ table[usize::from(((c >> 24) as u8) ^ b)])
}

struct Pages<'a> {
    out: Vec<u8>,
    serial: u32,
    seq: u32,
    table: &'a [u32; 256],
}

impl Pages<'_> {
    fn page(&mut self, packet: &[u8], granule: u64, flags: u8) {
        let mut lacing = vec![255u8; packet.len() / 255];
        lacing.push((packet.len() % 255) as u8);
        let mut p = Vec::with_capacity(27 + lacing.len() + packet.len());
        p.extend_from_slice(b"OggS");
        p.push(0);
        p.push(flags);
        p.extend_from_slice(&granule.to_le_bytes());
        p.extend_from_slice(&self.serial.to_le_bytes());
        p.extend_from_slice(&self.seq.to_le_bytes());
        p.extend_from_slice(&[0, 0, 0, 0]);
        p.push(lacing.len() as u8);
        p.extend_from_slice(&lacing);
        p.extend_from_slice(packet);
        let c = crc(self.table, &p);
        p[22..26].copy_from_slice(&c.to_le_bytes());
        self.out.extend_from_slice(&p);
        self.seq += 1;
    }
}

/// (RTP 시각, 페이로드) 차례 그대로 → Ogg Opus 바이트
pub fn encode(packets: &[(u32, &[u8])], serial: u32) -> Vec<u8> {
    let table = crc_table();
    let mut pg = Pages { out: Vec::new(), serial, seq: 0, table: &table };
    let stereo = packets.iter().any(|(_, p)| p.first().is_some_and(|t| t & 0x04 != 0));
    let mut head = Vec::from(&b"OpusHead"[..]);
    head.push(1);
    head.push(if stereo { 2 } else { 1 });
    head.extend_from_slice(&0u16.to_le_bytes());
    head.extend_from_slice(&48_000u32.to_le_bytes());
    head.extend_from_slice(&0i16.to_le_bytes());
    head.push(0);
    pg.page(&head, 0, 0x02);
    let vendor = b"oxlens-echo-bot";
    let mut tags = Vec::from(&b"OpusTags"[..]);
    tags.extend_from_slice(&(vendor.len() as u32).to_le_bytes());
    tags.extend_from_slice(vendor);
    tags.extend_from_slice(&0u32.to_le_bytes());
    pg.page(&tags, 0, 0);
    let mut granule = 0u64;
    let n = packets.len();
    for (i, (ts, p)) in packets.iter().enumerate() {
        if p.is_empty() {
            continue;
        }
        let own = packet_samples(p);
        granule += u64::from(own);
        let last = i + 1 == n;
        pg.page(p, granule, if last { 0x04 } else { 0 });
        // 다음 패킷까지 RTP 시각이 이 패킷 길이보다 더 뛰었으면(DTX 쉼) 빈 프레임으로 메운다 — 1초까지
        if let Some((next, _)) = packets.get(i + 1) {
            let jump = next.wrapping_sub(*ts);
            if own > 0 && jump > own && jump < 48_000 {
                let filler = [p[0] & 0xfc];
                let step = frame_samples(p[0] >> 3);
                let mut left = jump - own;
                while left >= step {
                    granule += u64::from(step);
                    pg.page(&filler, granule, 0);
                    left -= step;
                }
            }
        }
    }
    pg.out
}

pub fn write(path: &Path, packets: &[(u32, &[u8])], serial: u32) -> std::io::Result<()> {
    let mut f = std::fs::File::create(path)?;
    f.write_all(&encode(packets, serial))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn toc_durations() {
        // CELT 20ms(설정 31) · SILK 20ms(설정 1) · SILK 60ms · code 3 프레임 3 개 × 20ms
        assert_eq!(packet_samples(&[31 << 3]), 960);
        assert_eq!(packet_samples(&[1 << 3]), 960);
        assert_eq!(packet_samples(&[3 << 3]), 2880);
        assert_eq!(packet_samples(&[(31 << 3) | 3, 3]), 2880);
        assert_eq!(packet_samples(&[]), 0);
    }

    #[test]
    fn pages_have_valid_crc_and_dtx_fill() {
        // 20ms 패킷 둘 사이 100ms 쉼(DTX) → 빈 프레임 4 개로 메운다
        let a = [31u8 << 3, 1, 2, 3];
        let b = [31u8 << 3, 4, 5];
        let out = encode(&[(0, &a), (4800, &b)], 7);
        let table = crc_table();
        let mut i = 0;
        let mut pages = 0;
        let mut last_granule = 0;
        while i < out.len() {
            assert_eq!(&out[i..i + 4], b"OggS");
            let nseg = usize::from(out[i + 26]);
            let body: usize = out[i + 27..i + 27 + nseg].iter().map(|&x| usize::from(x)).sum();
            let len = 27 + nseg + body;
            let mut page = out[i..i + len].to_vec();
            let got = u32::from_le_bytes([page[22], page[23], page[24], page[25]]);
            page[22..26].copy_from_slice(&[0, 0, 0, 0]);
            assert_eq!(crc(&table, &page), got, "쪽 {pages} CRC");
            last_granule = u64::from_le_bytes(out[i + 6..i + 14].try_into().unwrap());
            i += len;
            pages += 1;
        }
        // 머리 둘 + 패킷 둘 + 빈 프레임 넷 · 끝 granule = 20 + 80 + 20ms
        assert_eq!(pages, 8);
        assert_eq!(last_granule, 960 * 6);
    }
}
