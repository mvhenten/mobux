//! Dictation clips arriving in parts.
//!
//! A 60 s clip takes over a minute on a mobile uplink, and the browser cannot
//! tell that apart from a dead server: its upload progress counts bytes handed
//! to the kernel, not bytes that arrived. So the browser sends a long clip in
//! parts and times each one on its own (`postRecording` in
//! `web/static/input-actions.js`). The parts are held here until `/transcribe`
//! takes the whole clip.
//!
//! The id is 128 random bits the browser made for one recording, so an upload
//! cannot name another's clip, and the bytes under an id never change.

use std::collections::HashMap;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use axum::http::StatusCode;

/// 60 s of 16 kHz mono 16-bit PCM is ~1.9 MB; 8 MB leaves ample room.
pub const CLIP_LIMIT_BYTES: usize = 8 * 1024 * 1024;
/// `CLIP_PART_BYTES` in `web/static/input-actions.js`.
pub const PART_LIMIT_BYTES: usize = 256 * 1024;
/// What all unfinished clips together may hold: sixteen of 60 s.
const TOTAL_LIMIT_BYTES: usize = 32 * 1024 * 1024;
/// Bounds the bookkeeping of clips that hold next to nothing.
const MAX_CLIPS: usize = 256;

/// A clip with no new part for this long was given up on by its browser,
/// which waits 30 s for a part.
const ABANDONED_AFTER: Duration = Duration::from_secs(120);

struct Clip {
    bytes: Vec<u8>,
    touched: Instant,
}

#[derive(Default)]
pub struct ClipParts {
    clips: Mutex<HashMap<String, Clip>>,
}

impl ClipParts {
    /// Add the part at `offset`. A part that is already here, because the
    /// browser sent it again or retries the recording, changes nothing.
    pub fn put(&self, id: String, offset: usize, part: &[u8]) -> Result<(), (StatusCode, String)> {
        let mut clips = self.clips.lock().unwrap();
        clips.retain(|_, clip| clip.touched.elapsed() < ABANDONED_AFTER);
        let held = clips.get(&id).map_or(0, |clip| clip.bytes.len());
        if offset > held {
            return Err((
                StatusCode::BAD_REQUEST,
                format!("part starts at byte {offset}, but only {held} bytes arrived"),
            ));
        }
        if offset + part.len() > CLIP_LIMIT_BYTES {
            return Err((
                StatusCode::PAYLOAD_TOO_LARGE,
                format!("clip is over {CLIP_LIMIT_BYTES} bytes"),
            ));
        }
        let new = part.get(held - offset..).unwrap_or_default();
        let total: usize = clips.values().map(|clip| clip.bytes.len()).sum();
        let full = !clips.contains_key(&id) && clips.len() >= MAX_CLIPS;
        if full || total + new.len() > TOTAL_LIMIT_BYTES {
            return Err((
                StatusCode::TOO_MANY_REQUESTS,
                "too many unfinished dictations; try again in two minutes".to_string(),
            ));
        }
        let clip = clips.entry(id).or_insert_with(|| Clip {
            bytes: Vec::new(),
            touched: Instant::now(),
        });
        clip.bytes.extend_from_slice(new);
        clip.touched = Instant::now();
        Ok(())
    }

    pub fn take(&self, id: &str) -> Option<Vec<u8>> {
        self.clips.lock().unwrap().remove(id).map(|clip| clip.bytes)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn refusal(result: Result<(), (StatusCode, String)>) -> StatusCode {
        result.unwrap_err().0
    }

    #[test]
    fn parts_join_into_one_clip_that_is_taken_once() {
        let parts = ClipParts::default();
        parts.put("a".into(), 0, b"RIFF").unwrap();
        parts.put("b".into(), 0, b"other").unwrap();
        parts.put("a".into(), 4, b"WAVE").unwrap();
        parts.put("a".into(), 0, b"RIFF").unwrap();
        parts.put("a".into(), 4, b"WAVEfmt ").unwrap();
        assert_eq!(parts.take("a").unwrap(), b"RIFFWAVEfmt ");
        assert!(parts.take("a").is_none());
    }

    #[test]
    fn a_gap_or_an_oversized_clip_is_refused() {
        let parts = ClipParts::default();
        assert_eq!(
            refusal(parts.put("a".into(), 4, b"WAVE")),
            StatusCode::BAD_REQUEST
        );
        parts.put("a".into(), 0, b"RIFF").unwrap();
        assert_eq!(
            refusal(parts.put("a".into(), 4, &vec![0; CLIP_LIMIT_BYTES])),
            StatusCode::PAYLOAD_TOO_LARGE
        );
    }

    #[test]
    fn a_full_store_refuses_new_clips_and_keeps_the_ones_it_has() {
        let parts = ClipParts::default();
        let clip = vec![1; CLIP_LIMIT_BYTES];
        for n in 0..TOTAL_LIMIT_BYTES / CLIP_LIMIT_BYTES {
            parts.put(n.to_string(), 0, &clip).unwrap();
        }
        assert_eq!(
            refusal(parts.put("new".into(), 0, b"RIFF")),
            StatusCode::TOO_MANY_REQUESTS
        );
        assert_eq!(parts.take("0").unwrap(), clip);
        parts.put("new".into(), 0, b"RIFF").unwrap();
    }

    #[test]
    fn a_flood_of_tiny_clips_is_refused() {
        let parts = ClipParts::default();
        for n in 0..MAX_CLIPS {
            parts.put(n.to_string(), 0, b"").unwrap();
        }
        assert_eq!(
            refusal(parts.put("new".into(), 0, b"")),
            StatusCode::TOO_MANY_REQUESTS
        );
    }
}
