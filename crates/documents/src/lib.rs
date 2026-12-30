//! Export new documents from session drafts. There is no caller-supplied
//! destination, overwrite mode, file reader, macro or external relationship.
mod office;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    fs,
    io::{Read, Seek, Write},
    path::{Path, PathBuf},
};

#[derive(Debug, Deserialize, Serialize, Copy, Clone, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Format {
    Txt,
    Docx,
    Xlsx,
}
impl Format {
    fn extension(self) -> &'static str {
        match self {
            Self::Txt => "txt",
            Self::Docx => "docx",
            Self::Xlsx => "xlsx",
        }
    }
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Document {
    pub title: String,
    pub content: String,
    pub format: Format,
}
#[derive(Debug, Serialize)]
pub struct Receipt {
    pub name: String,
    pub bytes: usize,
    pub sha256: String,
}

type Result<T> = std::result::Result<T, &'static str>;
const IO: &str = "storage";
const INVALID: &str = "invalid";

fn real_directory(dir: &Path) -> Result<()> {
    let meta = fs::symlink_metadata(dir).map_err(|_| IO)?;
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if meta.file_attributes() & 0x400 != 0 {
            return Err(IO);
        }
    }
    if !meta.is_dir() || meta.is_symlink() {
        return Err(IO);
    }
    Ok(())
}

pub fn folder(documents: &Path) -> Result<PathBuf> {
    if !documents.is_absolute() {
        return Err(IO);
    }
    let location = documents.join("MossHub Support");
    match fs::create_dir(&location) {
        Ok(()) => {}
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {}
        Err(_) => return Err(IO),
    }
    real_directory(&location)?;
    Ok(location)
}
fn allowed(c: char) -> bool {
    matches!(c, '\n' | '\t' | '\r')
        || (!c.is_control()
            && !matches!(c,'\u{FFFE}'|'\u{FFFF}'|'\u{202a}'..='\u{202e}'|'\u{2066}'..='\u{2069}'))
}

impl Document {
    fn render(&self) -> Result<Vec<u8>> {
        if self.title.trim().is_empty()
            || self.title.chars().count() > 64
            || !self.title.chars().all(|c| allowed(c) && !c.is_control())
            || self.content.is_empty()
            || self.content.len() > 96 * 1024
            || !self.content.chars().all(allowed)
        {
            return Err(INVALID);
        }
        let text = self.content.replace("\r\n", "\n").replace('\r', "\n");
        if text.split('\n').count() > 2000 {
            return Err(INVALID);
        }
        let bytes = match self.format {
            Format::Txt => format!("\u{feff}{}", text.replace('\n', "\r\n")).into_bytes(),
            Format::Docx => office::word(&self.title, &text)?,
            Format::Xlsx => office::sheet(&text)?,
        };
        Ok(bytes)
    }
    /// Re-open nothing by name. Verify the same temporary file handle,
    /// recheck the grant and publish atomically without replacing any file.
    pub fn save(&self, documents: &Path, active: impl Fn() -> bool) -> Result<Receipt> {
        if !active() {
            return Err("ended");
        }
        let bytes = self.render()?;
        let dir = folder(documents)?;
        let slug: String = self
            .title
            .chars()
            .filter(|c| c.is_alphanumeric() || *c == '-' || *c == '_')
            .take(30)
            .collect();
        let name = format!(
            "MossHub-{}-{}.{}",
            if slug.is_empty() { "Document" } else { &slug },
            &uuid::Uuid::new_v4().simple().to_string()[..10],
            self.format.extension()
        );
        let mut tmp = tempfile::NamedTempFile::new_in(&dir).map_err(|_| IO)?;
        tmp.write_all(&bytes).map_err(|_| IO)?;
        tmp.as_file().sync_all().map_err(|_| IO)?;
        tmp.rewind().map_err(|_| IO)?;
        let mut saved = Vec::with_capacity(bytes.len());
        (&mut tmp)
            .take(bytes.len() as u64 + 1)
            .read_to_end(&mut saved)
            .map_err(|_| IO)?;
        if bytes != saved {
            return Err(IO);
        }
        let sha256 = format!("{:x}", Sha256::digest(&saved));
        real_directory(&dir)?;
        if !active() {
            return Err("ended");
        }
        tmp.persist_noclobber(dir.join(&name)).map_err(|_| IO)?;
        Ok(Receipt {
            name,
            sha256,
            bytes: saved.len(),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{cell::Cell, io::Cursor};
    fn example(format: Format) -> Document {
        Document {
            title: "四月账单".into(),
            content: "品名\t编号\t件数\r\n图书 & 文具\t0007\t32\n=1+1\t0008\t2".into(),
            format,
        }
    }
    #[test]
    fn output_is_new_per_save_and_never_uses_title_as_path() {
        let tmp = tempfile::tempdir().unwrap();
        let mut d = example(Format::Txt);
        d.title = "../..\\outside.exe".into();
        let a = d.save(tmp.path(), || true).unwrap();
        let b = d.save(tmp.path(), || true).unwrap();
        assert_ne!(a.name, b.name);
        assert_eq!(a.sha256, b.sha256);
        assert!(a.name.ends_with(".txt") && !a.name.contains(['\\', '/']));
        let saved = fs::read(folder(tmp.path()).unwrap().join(a.name)).unwrap();
        assert_eq!(saved.len(), a.bytes);
        assert_eq!(
            String::from_utf8(saved).unwrap(),
            "\u{feff}品名\t编号\t件数\r\n图书 & 文具\t0007\t32\r\n=1+1\t0008\t2"
        );
    }
    #[test]
    fn end_before_commit_cleans_up_and_bad_input_is_rejected() {
        let tmp = tempfile::tempdir().unwrap();
        let count = Cell::new(0);
        let mut d = example(Format::Docx);
        assert_eq!(
            d.save(tmp.path(), || {
                count.set(count.get() + 1);
                count.get() < 2
            })
            .unwrap_err(),
            "ended"
        );
        assert_eq!(
            fs::read_dir(folder(tmp.path()).unwrap()).unwrap().count(),
            0
        );
        d.content = "bad\0text".into();
        assert!(d.render().is_err());
        assert!(serde_json::from_str::<Document>(
            r#"{"title":"x","content":"x","format":"txt","path":"extra"}"#
        )
        .is_err());
    }
    #[test]
    fn xlsx_strings_are_not_formulas_and_word_escapes_markup() {
        for (fmt, file) in [
            (Format::Xlsx, "xl/worksheets/sheet1.xml"),
            (Format::Docx, "word/document.xml"),
        ] {
            let bytes = example(fmt).render().unwrap();
            let mut zip = zip::ZipArchive::new(Cursor::new(bytes)).unwrap();
            assert!(zip
                .file_names()
                .all(|s| !s.contains("vba") && !s.contains("external")));
            let mut xml = String::new();
            zip.by_name(file).unwrap().read_to_string(&mut xml).unwrap();
            assert!(
                xml.contains("图书 &amp; 文具") && xml.contains("=1+1") && xml.contains("0007")
            );
            if fmt == Format::Xlsx {
                assert!(!xml.contains("<f>"));
                assert!(xml.contains("<v>32</v>"));
            }
        }
    }
}
