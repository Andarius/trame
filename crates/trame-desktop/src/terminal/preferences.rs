use std::{collections::BTreeMap, fs, io, path::Path};
use tokio::{runtime::Handle, sync::watch, task::JoinHandle};

type Values = BTreeMap<String, String>;

pub(crate) struct Preferences {
    values: Values,
    updates: Option<watch::Sender<Values>>,
    writer: Option<JoinHandle<()>>,
    runtime: Handle,
}

impl Preferences {
    pub(crate) fn load(root: &Path, runtime: &Handle) -> Self {
        let path = root.join("gpui-terminal.json");
        let values: Values = fs::read(&path)
            .ok()
            .and_then(|data| serde_json::from_slice(&data).ok())
            .unwrap_or_default();
        let (updates, mut rx) = watch::channel(values.clone());
        let writer = runtime.spawn(async move {
            while rx.changed().await.is_ok() {
                let values = rx.borrow_and_update().clone();
                let path = path.clone();
                let result = tokio::task::spawn_blocking(move || -> io::Result<()> {
                    let file = tempfile::NamedTempFile::new_in(path.parent().unwrap())?;
                    serde_json::to_writer(file.as_file(), &values)?;
                    file.persist(path)?;
                    Ok(())
                })
                .await;
                if !matches!(result, Ok(Ok(()))) {
                    eprintln!("Save terminal preferences: {result:?}");
                }
            }
        });
        Self {
            values,
            updates: Some(updates),
            writer: Some(writer),
            runtime: runtime.clone(),
        }
    }

    pub(crate) fn set(&mut self, key: String, value: String) {
        if key.starts_with("trame:term") && self.values.get(&key) != Some(&value) {
            self.values.insert(key, value);
            if let Some(updates) = &self.updates {
                updates.send_replace(self.values.clone());
            }
        }
    }

    pub(crate) fn json(&self) -> String {
        serde_json::to_string(&self.values).expect("string map")
    }
}

impl Drop for Preferences {
    fn drop(&mut self) {
        self.updates.take();
        if let Some(writer) = self.writer.take() {
            let _ = self.runtime.block_on(writer);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn closing_flushes_the_latest_layout_and_preserves_other_preferences() {
        let root = tempfile::tempdir().unwrap();
        let runtime = tokio::runtime::Runtime::new().unwrap();
        let path = root.path().join("gpui-terminal.json");
        fs::write(&path, r#"{"trame:termFontStep":"2"}"#).unwrap();
        let mut store = Preferences::load(root.path(), runtime.handle());
        store.set("trame:termLayout".into(), "first".into());
        store.set("trame:termLayout".into(), "second".into());
        store.set("other".into(), "ignored".into());
        drop(store);
        let saved: Values = serde_json::from_slice(&fs::read(path).unwrap()).unwrap();
        assert_eq!(
            saved,
            Values::from([
                ("trame:termFontStep".into(), "2".into()),
                ("trame:termLayout".into(), "second".into()),
            ])
        );
    }
}
