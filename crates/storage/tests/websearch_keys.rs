#![cfg(all(target_os = "linux", feature = "preferences"))]

use harmony_storage::{initialize_websearch_keys, load_websearch_keys};
use std::{
    fs,
    os::unix::fs::{PermissionsExt, symlink},
    time::SystemTime,
};

#[test]
fn websearch_keys_are_separate_private_and_not_overwritten() {
    let home = std::env::temp_dir().join(format!(
        "harmony-websearch-keys-{}-{}",
        std::process::id(),
        SystemTime::now()
            .duration_since(SystemTime::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    fs::create_dir(&home).unwrap();
    assert!(load_websearch_keys(&home).unwrap().is_none());
    initialize_websearch_keys(&home).unwrap();
    let root = home.join(".pi/harmony");
    let path = root.join("websearch-keys.toml");
    assert_eq!(
        fs::metadata(&path).unwrap().permissions().mode() & 0o777,
        0o600
    );
    assert!(!root.join("preferences.toml").exists());
    let source = "exa = \"synthetic-exa-key\"\nparallel = \"synthetic-parallel-key\"\n";
    fs::write(&path, source).unwrap();
    initialize_websearch_keys(&home).unwrap();
    assert_eq!(fs::read_to_string(&path).unwrap(), source);
    let keys = load_websearch_keys(&home).unwrap().unwrap();
    assert!(keys.key("exa").is_some());
    assert!(keys.key("parallel").is_some());
    assert!(keys.key("tavily").is_none());
    fs::set_permissions(&path, fs::Permissions::from_mode(0o644)).unwrap();
    assert!(load_websearch_keys(&home).is_err());
    fs::set_permissions(&path, fs::Permissions::from_mode(0o600)).unwrap();
    let alias = root.join("alias");
    fs::hard_link(&path, &alias).unwrap();
    assert!(load_websearch_keys(&home).is_err());
    fs::remove_file(&path).unwrap();
    symlink(&alias, &path).unwrap();
    assert!(load_websearch_keys(&home).is_err());
    fs::remove_file(&path).unwrap();
    fs::rename(alias, &path).unwrap();
    fs::write(&path, "bad = \"sensitive-fixture-content\"").unwrap();
    let error = load_websearch_keys(&home).err().unwrap();
    assert!(!error.to_string().contains("sensitive-fixture-content"));
    fs::remove_dir_all(home).unwrap();
}
