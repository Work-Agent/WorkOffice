//! 把全部 XRB1 测试夹具写到指定目录（供 Node 侧做 Rust→TS Decoder 对拍）。
//! 用法：cargo run --quiet --example encode_fixtures -- <out-dir>

use std::env;
use std::fs;
use std::path::PathBuf;

fn main() {
    let args: Vec<String> = env::args().collect();
    let Some(out_dir) = args.get(1) else {
        eprintln!("usage: encode_fixtures <out-dir>");
        std::process::exit(2);
    };
    let dir = PathBuf::from(out_dir);
    if let Err(error) = fs::create_dir_all(&dir) {
        eprintln!("create {} failed: {error}", dir.display());
        std::process::exit(1);
    }
    for (name, frame) in xrb1::fixtures::encoded_frames() {
        let path = dir.join(format!("{name}.xrb"));
        if let Err(error) = fs::write(&path, &frame) {
            eprintln!("write {} failed: {error}", path.display());
            std::process::exit(1);
        }
    }
}
