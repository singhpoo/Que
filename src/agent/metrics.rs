//! Opt-in, local counts of batches and the compact text the driver produced.
//! Model prompts, billing, images and protocol framing are separate quantities.
use super::*;

#[derive(Clone, Copy, PartialEq, Default)]
pub(super) enum Mode {
    #[default]
    Off,
    Bytes,
    Tokens,
}

impl Mode {
    pub(super) fn check(self) -> Result<()> {
        if self == Self::Tokens {
            #[cfg(not(feature = "tokens"))]
            return Err("--tokens needs a build with --features tokens".into());
            #[cfg(feature = "tokens")]
            let _ = tiktoken_rs::o200k_base_singleton();
        }
        Ok(())
    }

    pub(super) fn measure(self, batch: &str, reply: &V, elapsed: Duration) -> V {
        let text = reply["text"].as_str().unwrap_or_default();
        let mut snapshots = 0;
        let mut rows = 0;
        let mut removed = 0;
        let mut queries = 0;
        let mut lines = 0;
        for line in text.lines() {
            lines += 1;
            if line.starts_with('d') && line.as_bytes().get(1).is_some_and(u8::is_ascii_digit) {
                snapshots += 1;
            } else if line.starts_with("QUERY ") {
                queries += 1;
            } else if line.starts_with("-[") {
                removed += 1 + line.matches(',').count();
            } else if line.starts_with('+')
                || line.as_bytes().first().is_some_and(u8::is_ascii_digit)
            {
                rows += 1;
            }
        }
        let images = reply["images"].as_array().map(Vec::len).unwrap_or(0);
        let result = json!({
            "elapsedUs":elapsed.as_micros(), "commandBytes":batch.len(),
            "observationBytes":text.len(), "lines":lines, "rows":rows,
            "removed":removed, "queries":queries, "snapshots":snapshots, "images":images,
        });
        #[cfg(feature = "tokens")]
        if self == Self::Tokens {
            let tokenizer = tiktoken_rs::o200k_base_singleton();
            let mut result = result;
            result["encoding"] = json!("o200k_base");
            result["commandTokens"] = json!(tokenizer.encode_ordinary(batch).len());
            result["observationTokens"] = json!(tokenizer.encode_ordinary(text).len());
            return result;
        }
        result
    }
}
