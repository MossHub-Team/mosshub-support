use super::*;
use std::net::TcpListener;

fn pin(bytes: &[u8]) -> Pin {
    Pin {
        api: 1,
        kind: "runtime".into(),
        asset: None,
        bytes: bytes.len() as u64,
        sha256: format!("{:x}", Sha256::digest(bytes)),
    }
}

#[test]
fn only_declared_bounded_assets_can_be_selected() {
    let mut value = json!({"kind":"connection","asset":"assets/support-connection-9abc_0.js",
        "bytes":50, "api":1, "sha256":"a".repeat(64)});
    let valid = |v: &Value| Pin::parse(&serde_json::to_vec(v).unwrap(), "connection").is_ok();
    assert!(valid(&value));
    for bad in [
        json!({"asset":"assets/../index.html"}),
        json!({"asset":"assets/support-connection-../x.js"}),
        json!({"kind":"runtime"}),
        json!({"bytes":0}),
        json!({"bytes":2_000_000}),
        json!({"sha256":"bad"}),
    ] {
        let mut changed = value.clone();
        for (k, v) in bad.as_object().unwrap() {
            changed[k] = v.clone();
        }
        assert!(!valid(&changed));
    }
    value["api"] = json!(2);
    assert!(!valid(&value));
}

#[tokio::test]
async fn local_probe_and_resumed_download_check_the_entire_digest() {
    let temp = tempfile::tempdir().unwrap();
    let part = || Part::load(temp.path(), pin(b"12345678")).unwrap();
    let path = part().file;
    let progress = Channel::new(|_| Ok(()));
    assert_eq!(part().remaining(), 8);
    assert!(part().get(true, &progress).await.is_err());
    assert!(!path.exists());
    fs::write(&path, b"1234").unwrap();
    assert_eq!(part().remaining(), 4);
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}/runtime.zip", listener.local_addr().unwrap())
        .parse()
        .unwrap();
    let thread = std::thread::spawn(move || {
        let (mut sock, _) = listener.accept().unwrap();
        let mut buf = [0; 4096];
        let size = sock.read(&mut buf).unwrap();
        assert!(String::from_utf8_lossy(&buf[..size])
            .to_ascii_lowercase()
            .contains("range: bytes=4-"));
        sock.write_all(b"HTTP/1.1 206 Partial Content\r\nContent-Length: 4\r\nContent-Range: bytes 4-7/8\r\nConnection: close\r\n\r\n5678").unwrap();
    });
    let http = reqwest::Client::builder()
        .no_proxy()
        .timeout(Duration::from_secs(5))
        .build()
        .unwrap();
    assert_eq!(
        part().fetch(&http, &[url], 4, &progress).await.unwrap(),
        b"12345678"
    );
    thread.join().unwrap();
    assert_eq!(part().remaining(), 0);
    assert_eq!(part().get(true, &progress).await.unwrap(), b"12345678");
    fs::write(&path, b"1234567!").unwrap();
    assert_eq!(part().remaining(), 8);
    assert!(part().get(true, &progress).await.is_err());
}

fn zip_with(name: &str) -> Vec<u8> {
    let mut z = zip::ZipWriter::new(Cursor::new(Vec::<u8>::new()));
    for path in [
        "node.exe",
        "DesktopCommanderMCP/dist/server.js",
        "DesktopCommanderMCP/package.json",
        name,
    ] {
        z.start_file(path, zip::write::SimpleFileOptions::default())
            .unwrap();
        z.write_all(b"local-test").unwrap();
    }
    z.finish().unwrap().into_inner()
}

#[test]
fn extraction_requires_normal_files_and_obeys_cancellation() {
    for bad in [
        "../launcher.mjs",
        "DesktopCommanderMCP/../launcher.mjs",
        "node.exe:stream",
        "unexpected.exe",
    ] {
        assert!(unpack(&zip_with(bad), |_, _| Ok(())).is_err());
    }
    let good = zip_with("launcher.mjs");
    assert!(matches!(
        unpack(&good, |_, _| Err("session")),
        Err("session")
    ));
    let loaded = unpack(&good, |_, _| Ok(())).unwrap();
    assert_eq!(
        fs::read(loaded.root().unwrap().join("launcher.mjs")).unwrap(),
        b"local-test"
    );
}

#[test]
#[ignore = "requires the on-demand module output built by stage-support-core.ps1"]
fn staged_customer_package() {
    let root = PathBuf::from(std::env::var_os("MOSSHUB_TEST_SUPPORT_CORE").unwrap());
    for (kind, descriptor) in [
        ("connection", "support-connection.json"),
        ("runtime", "runtime.json"),
    ] {
        let pin = Pin::parse(&fs::read(root.join(descriptor)).unwrap(), kind).unwrap();
        let archive = root
            .join("modules/support-core")
            .join(&pin.sha256)
            .join(pin.filename());
        let Cache::Verified(bytes) = pin.cached(&archive).unwrap() else {
            panic!("wrong staged bytes")
        };
        if kind == "connection" {
            let source = std::str::from_utf8(&bytes).unwrap();
            assert!(source.contains("RTCPeerConnection") && source.contains("mosshub-assist-v1"));
        } else {
            let runtime = unpack(&bytes, |_, _| Ok(())).unwrap();
            assert!(runtime
                .root()
                .unwrap()
                .join("DesktopCommanderMCP/node_modules/@modelcontextprotocol/sdk/package.json")
                .is_file());
            // Wait for test-owned temporary files to close before the test process exits.
            let mut runtime = runtime;
            runtime.0.take().unwrap().close().unwrap();
        }
    }
}
