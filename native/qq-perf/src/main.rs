mod html_text;
mod palette;
use std::io::{self, Read, Write};

const MAX_INPUT: usize = 2 * 1024 * 1024;

// Local pipe protocol. One outstanding request, big-endian byte lengths.
fn main() -> io::Result<()> {
    let mut input = io::stdin().lock();
    let mut output = io::stdout().lock();
    loop {
        let mut frame = [0u8; 5];
        if input.read(&mut frame[..1])? == 0 {
            return Ok(());
        }
        input.read_exact(&mut frame[1..])?;
        let len = u32::from_be_bytes(frame[1..].try_into().unwrap()) as usize;
        if len > MAX_INPUT
            || !((frame[0] == 0 && len == 0)
                || frame[0] == 1
                || (matches!(frame[0], 2 | 3) && len == 64 * 96 * 3))
        {
            return Err(io::ErrorKind::InvalidData.into());
        }
        let mut data = vec![0; len];
        input.read_exact(&mut data)?;
        let text = if frame[0] == 0 {
            "qq-perf/1".to_owned()
        } else if frame[0] == 3 {
            palette::extract_hair(&data)
        } else if frame[0] == 2 {
            palette::extract(&data)
        } else {
            let html = std::str::from_utf8(&data).map_err(|_| io::ErrorKind::InvalidData)?;
            html_text::html_to_text(html)
        };
        output.write_all(&(text.len() as u32).to_be_bytes())?;
        output.write_all(text.as_bytes())?;
        output.flush()?;
    }
}
