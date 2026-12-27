mod hash;
mod html_text;
mod palette;
use std::io::{self, Read, Write};

const MAX_INPUT: usize = 2 * 1024 * 1024;

// Local pipe protocol. One outstanding request, big-endian byte lengths.
// Ops: 0 hello, 1 html->text, 2/3/5 palette, 4 counters,
// 6 sha256(payload) -> 64 hex ASCII, 7 bounded head probe
// (u32be max + utf8 path -> raw head bytes), 8 sha256 file -> 64 hex ASCII.
fn valid_frame(op: u8, len: usize) -> bool {
    len <= MAX_INPUT
        && match op {
            0 | 4 => len == 0,
            1 => true,
            2 | 3 | 5 => len == 64 * 96 * 3,
            6 => true,
            7 => len >= 5,
            8 => len > 0,
            _ => false,
        }
}

fn main() -> io::Result<()> {
    let mut input = io::stdin().lock();
    let mut output = io::stdout().lock();
    // op 4 reads counters without changing them. Payload sizes exclude framing.
    let mut counts = [0u64; 6];
    let mut bytes = 0u64;
    loop {
        let mut frame = [0u8; 5];
        if input.read(&mut frame[..1])? == 0 {
            return Ok(());
        }
        input.read_exact(&mut frame[1..])?;
        let op = frame[0];
        let len = u32::from_be_bytes(frame[1..].try_into().unwrap()) as usize;
        if !valid_frame(op, len) {
            return Err(io::ErrorKind::InvalidData.into());
        }
        let mut data = vec![0; len];
        input.read_exact(&mut data)?;
        let response: Vec<u8> = if op == 4 {
            format!(
                r#"{{"hello":{},"html":{},"full":{},"hair":{},"pair":{},"bytes":{}}}"#,
                counts[0], counts[1], counts[2], counts[3], counts[5], bytes
            )
            .into_bytes()
        } else if op == 0 {
            b"qq-perf/1".to_vec()
        } else if op == 6 {
            hash::sha256_hex(&data).into_bytes()
        } else if op == 7 {
            let max_bytes = u32::from_be_bytes(data[0..4].try_into().unwrap()) as usize;
            let path = std::str::from_utf8(&data[4..]).map_err(|_| io::ErrorKind::InvalidData)?;
            hash::read_head(path, max_bytes)?
        } else if op == 8 {
            let path = std::str::from_utf8(&data).map_err(|_| io::ErrorKind::InvalidData)?;
            hash::sha256_file_hex(path)?.into_bytes()
        } else if op == 5 {
            palette::extract_pair(&data).into_bytes()
        } else if op == 3 {
            palette::extract_hair(&data).into_bytes()
        } else if op == 2 {
            palette::extract(&data).into_bytes()
        } else {
            let html = std::str::from_utf8(&data).map_err(|_| io::ErrorKind::InvalidData)?;
            html_text::html_to_text(html).into_bytes()
        };
        output.write_all(&(response.len() as u32).to_be_bytes())?;
        output.write_all(&response)?;
        output.flush()?;
        if op != 4 {
            if (op as usize) < counts.len() {
                let count = &mut counts[op as usize];
                *count = count.saturating_add(1);
            }
            bytes = bytes.saturating_add(len as u64);
        }
    }
}
