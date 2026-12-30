use super::{Result, INVALID, IO};
use std::io::{Cursor, Write};
use zip::{write::SimpleFileOptions, ZipWriter};

const XML: &str = r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>"#;
const NS: &str = "http://schemas.openxmlformats.org";
fn escape(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
}
fn relation(kind: &str, target: &str) -> String {
    format!(
        r#"<Relationship Id="rId1" Type="{NS}/officeDocument/2006/relationships/{kind}" Target="{target}"/>"#
    )
}
fn relations(body: &str) -> String {
    format!(r#"<Relationships xmlns="{NS}/package/2006/relationships">{body}</Relationships>"#)
}
fn package(parts: Vec<(&str, &str, String)>) -> Result<Vec<u8>> {
    let mut zip = ZipWriter::new(Cursor::new(Vec::new()));
    let mut types = format!(
        r#"<Types xmlns="{NS}/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>"#
    );
    let mut write = |name: &str, body: &str| -> Result<()> {
        zip.start_file(
            name,
            SimpleFileOptions::default().compression_method(zip::CompressionMethod::Deflated),
        )
        .map_err(|_| IO)?;
        zip.write_all(XML.as_bytes()).map_err(|_| IO)?;
        zip.write_all(body.as_bytes()).map_err(|_| IO)
    };
    write(
        "_rels/.rels",
        &relations(&relation("officeDocument", parts[0].0)),
    )?;
    for (path, ty, body) in parts {
        if !ty.is_empty() {
            types.push_str(&format!(r#"<Override PartName="/{path}" ContentType="application/vnd.openxmlformats-officedocument.{ty}+xml"/>"#));
        }
        write(path, &body)?;
    }
    types.push_str("</Types>");
    write("[Content_Types].xml", &types)?;
    Ok(zip.finish().map_err(|_| IO)?.into_inner())
}

pub(crate) fn word(title: &str, text: &str) -> Result<Vec<u8>> {
    let mut doc = format!(r#"<w:document xmlns:w="{NS}/wordprocessingml/2006/main"><w:body>"#);
    for (line, value) in std::iter::once(title).chain(text.split('\n')).enumerate() {
        let (color, size, spacing, weight) = if line == 0 {
            ("16504C", 35, 300, "<w:b/>")
        } else {
            ("263641", 22, 115, "")
        };
        let content = value
            .split('\t')
            .map(escape)
            .collect::<Vec<_>>()
            .join(r#"</w:t><w:tab/><w:t xml:space="preserve">"#);
        doc.push_str(&format!(r#"<w:p><w:pPr><w:spacing w:after="{spacing}" w:line="340" w:lineRule="auto"/></w:pPr><w:r><w:rPr><w:rFonts w:ascii="Calibri" w:eastAsia="Microsoft YaHei"/>{weight}<w:color w:val="{color}"/><w:sz w:val="{size}"/></w:rPr><w:t xml:space="preserve">{content}</w:t></w:r></w:p>"#));
    }
    doc.push_str(r#"<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1200" w:bottom="1200" w:right="1220" w:left="1220" w:gutter="0" w:header="600" w:footer="600"/></w:sectPr></w:body></w:document>"#);
    package(vec![(
        "word/document.xml",
        "wordprocessingml.document.main",
        doc,
    )])
}

fn numeric(token: &str) -> bool {
    // Preserve identifiers, leading zeros, large numbers and formula-like
    // strings literally. Excel gets no formulas, hyperlinks or macros.
    let unsigned = token.strip_prefix('-').unwrap_or(token);
    let (integer, fraction) = unsigned.split_once('.').unwrap_or((unsigned, ""));
    !integer.is_empty()
        && (integer == "0" || !integer.starts_with('0'))
        && integer.len() + fraction.len() <= 15
        && !token.ends_with('.')
        && integer
            .bytes()
            .chain(fraction.bytes())
            .all(|v| v.is_ascii_digit())
}
pub(crate) fn sheet(text: &str) -> Result<Vec<u8>> {
    let rows: Vec<_> = text
        .lines()
        .map(|s| s.split('\t').collect::<Vec<_>>())
        .collect();
    let n = rows.len();
    let cols = rows.first().map(Vec::len).unwrap_or(0);
    if !(1..=26).contains(&cols)
        || n == 0
        || n * cols > 12000
        || rows
            .iter()
            .any(|r| r.len() != cols || r.iter().any(|s| s.encode_utf16().count() > 32767))
    {
        return Err(INVALID);
    }
    let letter = |c: usize| char::from(b'A' + c as u8);
    let last = letter(cols - 1);
    let mut sheet = format!(
        r#"<worksheet xmlns="{NS}/spreadsheetml/2006/main"><dimension ref="A1:{last}{n}"/><sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews><cols>"#
    );
    for c in 0..cols {
        let width = rows
            .iter()
            .map(|r| {
                r[c].chars()
                    .map(|ch| if ch.is_ascii() { 1 } else { 2 })
                    .sum::<usize>()
            })
            .max()
            .unwrap_or(0);
        let col = c + 1;
        let width = (width + 4).clamp(12, 58);
        sheet.push_str(&format!(
            r#"<col min="{col}" max="{col}" width="{width}" customWidth="1"/>"#
        ));
    }
    sheet.push_str("</cols><sheetData>");
    for (i, row) in rows.iter().enumerate() {
        let idx = i + 1;
        let height = if i == 0 { 26 } else { 21 };
        sheet.push_str(&format!(
            r#"<row r="{idx}" ht="{height}" customHeight="1">"#
        ));
        for (c, cell) in row.iter().enumerate() {
            let col = letter(c);
            let style = if i == 0 {
                1
            } else if i % 2 == 0 {
                2
            } else {
                0
            };
            if i > 0 && numeric(cell) {
                sheet.push_str(&format!(
                    r#"<c r="{col}{idx}" s="{style}"><v>{cell}</v></c>"#
                ));
            } else {
                sheet.push_str(&format!(r#"<c r="{col}{idx}" s="{style}" t="inlineStr"><is><t xml:space="preserve">{}</t></is></c>"#,escape(cell)));
            }
        }
        sheet.push_str("</row>");
    }
    sheet.push_str(&format!(
        r#"</sheetData><autoFilter ref="A1:{last}{n}"/></worksheet>"#
    ));
    let workbook = format!(
        r#"<workbook xmlns="{NS}/spreadsheetml/2006/main" xmlns:r="{NS}/officeDocument/2006/relationships"><sheets><sheet name="数据" sheetId="1" r:id="rId1"/></sheets></workbook>"#
    );
    let rel = relations(
        &(relation("worksheet", "worksheets/sheet1.xml")
            + &relation("styles", "styles.xml").replace("rId1", "rId2")),
    );
    let styles = format!(
        r#"<styleSheet xmlns="{NS}/spreadsheetml/2006/main">
<fonts count="2"><font><sz val="11"/><color rgb="FF263641"/><name val="Calibri"/></font><font><b/><sz val="11"/><color rgb="FFFFFFFF"/><name val="Calibri"/></font></fonts>
<fills count="4"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FF16504C"/></patternFill></fill><fill><patternFill patternType="solid"><fgColor rgb="FFF0F6F5"/></patternFill></fill></fills>
<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>
<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>
<cellXfs count="3"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="1" fillId="2" borderId="0" xfId="0" applyFont="1" applyFill="1"/><xf numFmtId="0" fontId="0" fillId="3" borderId="0" xfId="0" applyFill="1"/></cellXfs>
<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>"#
    );
    package(vec![
        ("xl/workbook.xml", "spreadsheetml.sheet.main", workbook),
        ("xl/_rels/workbook.xml.rels", "", rel),
        ("xl/worksheets/sheet1.xml", "spreadsheetml.worksheet", sheet),
        ("xl/styles.xml", "spreadsheetml.styles", styles),
    ])
}
