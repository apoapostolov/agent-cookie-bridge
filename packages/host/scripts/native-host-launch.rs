#![windows_subsystem = "windows"]

use std::env;
use std::os::windows::process::CommandExt;
use std::process::{Command, Stdio};

const CREATE_NO_WINDOW: u32 = 0x0800_0000;
const NODE: &str = env!("ACB_NODE_PATH");
const HOST: &str = env!("ACB_HOST_SCRIPT");

fn main() {
    let args: Vec<String> = env::args().skip(1).collect();
    match Command::new(NODE)
        .arg(HOST)
        .args(&args)
        .stdin(Stdio::inherit())
        .stdout(Stdio::inherit())
        .stderr(Stdio::inherit())
        .creation_flags(CREATE_NO_WINDOW)
        .status()
    {
        Ok(status) => std::process::exit(status.code().unwrap_or(1)),
        Err(error) => {
            eprintln!("native host launch failed: {error}");
            std::process::exit(1);
        }
    }
}
