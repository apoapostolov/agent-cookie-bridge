#![windows_subsystem = "windows"]

use std::env;
use std::fs;
use std::os::windows::process::CommandExt;
use std::path::PathBuf;
use std::process::{Command, Stdio};

const CREATE_NO_WINDOW: u32 = 0x0800_0000;
const SIDECAR: &str = "native-host-launch.cfg";

fn sidecar_path() -> Result<PathBuf, String> {
    let executable = env::current_exe().map_err(|error| format!("cannot find launcher path: {error}"))?;
    let directory = executable.parent().ok_or("launcher has no parent directory")?;
    Ok(directory.join(SIDECAR))
}

fn read_paths() -> Result<(String, String), String> {
    let sidecar = sidecar_path()?;
    let text = fs::read_to_string(&sidecar)
        .map_err(|error| format!("cannot read {}: {error}", sidecar.display()))?;
    let mut node = None;
    let mut host_script = None;
    for line in text.lines() {
        let line = line.trim_end_matches('\r');
        if let Some(value) = line.strip_prefix("node=") {
            node = Some(value.to_string());
        } else if let Some(value) = line.strip_prefix("hostScript=") {
            host_script = Some(value.to_string());
        }
    }
    match (node, host_script) {
        (Some(node), Some(host_script)) if !node.is_empty() && !host_script.is_empty() => {
            Ok((node, host_script))
        }
        _ => Err(format!("{} must define node and hostScript", sidecar.display())),
    }
}

fn main() {
    let (node, host_script) = match read_paths() {
        Ok(paths) => paths,
        Err(error) => {
            eprintln!("native host launch failed: {error}");
            std::process::exit(1);
        }
    };
    let args: Vec<String> = env::args().skip(1).collect();
    match Command::new(node)
        .arg(host_script)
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
