//! Harness for the deterministic fixture server (PRD 14.1).
//!
//! The server is spawned as a child process; it prints one JSON line with its
//! ports, and the child is killed when the harness is dropped.

#![allow(dead_code)]

use serde_json::Value;
use std::io::{BufRead, BufReader};
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};

pub struct Fixture {
    child: Child,
    pub base: String,
    pub cross_base: String,
}

impl Fixture {
    pub fn start() -> Fixture {
        let script = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../../fixtures/server.js");
        let script = script
            .canonicalize()
            .unwrap_or_else(|e| panic!("fixture script missing at {script:?}: {e}"));
        let mut child = Command::new("node")
            .arg(&script)
            .arg("--port")
            .arg("0")
            .stdout(Stdio::piped())
            .stderr(Stdio::inherit())
            .spawn()
            .expect("node must be installed to run the fixture server");

        let stdout = child.stdout.take().expect("fixture stdout");
        let mut reader = BufReader::new(stdout);
        let mut line = String::new();
        reader
            .read_line(&mut line)
            .expect("the fixture server must report its ports");
        let info: Value = serde_json::from_str(line.trim())
            .unwrap_or_else(|e| panic!("invalid fixture banner {line:?}: {e}"));

        Fixture {
            child,
            base: info["base"].as_str().expect("base url").to_string(),
            cross_base: info["crossBase"]
                .as_str()
                .expect("cross base url")
                .to_string(),
        }
    }

    pub fn url(&self, path: &str) -> String {
        format!("{}{}", self.base, path)
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

/// A unique temporary directory for one test.
pub fn temp_dir(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("bdm-it-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).expect("temporary directory");
    dir
}
