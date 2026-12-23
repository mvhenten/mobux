//! Dictation clips arriving in parts.
//!
//! A 60 s clip takes over a minute on a mobile uplink, and the browser cannot
//! tell that apart from a dead server: its upload progress counts bytes handed
//! to the kernel, not bytes that arrived. So the browser sends the clip in
//! parts and times each one on its own (`postRecording` in
//! `web/static/input-actions.js`). The parts are held here until `/transcribe`
//! takes the whole clip.

use std::collections::HashMap;
use std::sync::Mutex;
use std::time::{Duration, Instant};

/// 60 s of 16 kHz mono 16-bit PCM is ~1.9 MB; 8 MB leaves ample room.
pub const CLIP_LIMIT_BYTES: usize = 8 * 1024 * 1024;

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
    /// Add a part at `offset`. A part that arrives twice, as when the browser
    /// resends it on a fresh connection, lands on the same bytes.
    pub fn put(&self, id: String, offset: usize, part: &[u8]) -> Result<(), String> {
        let mut clips = self.clips.lock().unwrap();
        clips.retain(|_, clip| clip.touched.elapsed() < ABANDONED_AFTER);
        let held = clips.get(&id).map_or(0, |clip| clip.bytes.len());
        if offset > held {
            return Err(format!(
                "part starts at byte {offset}, but only {held} bytes arrived"
            ));
        }
        if offset + part.len() > CLIP_LIMIT_BYTES {
            return Err(format!("clip is over {CLIP_LIMIT_BYTES} bytes"));
        }
        let clip = clips.entry(id).or_insert_with(|| Clip {
            bytes: Vec::new(),
            touched: Instant::now(),
        });
        clip.bytes.truncate(offset);
        clip.bytes.extend_from_slice(part);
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

    #[test]
    fn parts_join_into_one_clip_that_is_taken_once() {
        let parts = ClipParts::default();
        parts.put("a".into(), 0, b"RIFF").unwrap();
        parts.put("b".into(), 0, b"other").unwrap();
        parts.put("a".into(), 4, b"WAVE").unwrap();
        parts.put("a".into(), 4, b"WAVE").unwrap();
        assert_eq!(parts.take("a").unwrap(), b"RIFFWAVE");
        assert!(parts.take("a").is_none());
    }

    #[test]
    fn a_gap_or_an_oversized_clip_is_refused() {
        let parts = ClipParts::default();
        assert!(parts.put("a".into(), 4, b"WAVE").is_err());
        parts.put("a".into(), 0, b"RIFF").unwrap();
        assert!(parts
            .put("a".into(), 4, &vec![0; CLIP_LIMIT_BYTES])
            .is_err());
    }
}
