use std::collections::HashSet;

use harmony_core::Error;
use roxmltree::{Node, NodeId};

use super::{invalid_docx, package};

const MC_NS: &str = "http://schemas.openxmlformats.org/markup-compatibility/2006";
const WORD_NS: [&str; 2] = [
    "http://schemas.openxmlformats.org/wordprocessingml/2006/main",
    "http://purl.oclc.org/ooxml/wordprocessingml/main",
];

pub(super) fn body(source: &str) -> Result<String, Error> {
    let doc = package::xml(source, 100_000)?;
    if doc
        .descendants()
        .any(|node| node.ancestors().take(66).count() > 65)
    {
        return Err(super::too_large());
    }
    let root = doc.root_element();
    let ns = root
        .tag_name()
        .namespace()
        .filter(|ns| WORD_NS.contains(ns))
        .filter(|ns| root.has_tag_name((*ns, "document")))
        .ok_or_else(invalid_docx)?;
    let body = root
        .children()
        .find(|node| node.has_tag_name((ns, "body")))
        .ok_or_else(invalid_docx)?;
    let rejected = rejected_alternatives(body);
    let hidden_runs = body
        .descendants()
        .filter(|node| node.has_tag_name((ns, "r")) && directly_hidden(*node, ns))
        .map(|node| node.id())
        .collect::<HashSet<_>>();
    let mut out = String::new();
    let mut last_cell: Option<Node<'_, '_>> = None;
    let mut paragraph = false;
    for part in body
        .descendants()
        .filter(|node| node.has_tag_name((ns, "p")))
    {
        if hidden(part, body, ns, &rejected) {
            continue;
        }
        let cell = part
            .ancestors()
            .take_while(|node| *node != body)
            .find(|node| node.has_tag_name((ns, "tc")));
        if paragraph {
            let same_row = matches!((last_cell, cell), (Some(a), Some(b))
                if a != b && a.parent() == b.parent());
            out.push(if same_row { '\t' } else { '\n' });
        }
        last_cell = cell;
        paragraph = true;
        for node in part
            .descendants()
            .filter(|node| node.is_element() && node.tag_name().namespace() == Some(ns))
        {
            let tag = node.tag_name().name();
            if !node.parent_element().is_some_and(|parent| {
                parent.has_tag_name((ns, "r")) && !hidden_runs.contains(&parent.id())
            }) || !matches!(
                tag,
                "t" | "tab" | "br" | "cr" | "noBreakHyphen" | "softHyphen"
            ) || hidden(node, part, ns, &rejected)
            {
                continue;
            }
            match tag {
                "t" => out.push_str(node.text().unwrap_or_default()),
                "tab" => out.push('\t'),
                "br" | "cr" => out.push('\n'),
                "noBreakHyphen" => out.push('\u{2011}'),
                "softHyphen" => out.push('\u{00ad}'),
                _ => unreachable!(),
            }
        }
    }
    if paragraph {
        out.push('\n');
    }
    Ok(out)
}

fn directly_hidden(run: Node<'_, '_>, ns: &str) -> bool {
    run.children()
        .filter(|node| node.has_tag_name((ns, "rPr")))
        .flat_map(|properties| properties.children())
        .any(|flag| {
            (flag.has_tag_name((ns, "vanish")) || flag.has_tag_name((ns, "webHidden")))
                && flag
                    .attribute((ns, "val"))
                    .is_none_or(|value| matches!(value, "true" | "1" | "on"))
        })
}

fn rejected_alternatives(body: Node<'_, '_>) -> HashSet<NodeId> {
    let mut rejected = HashSet::new();
    for alternate in body
        .descendants()
        .filter(|node| node.has_tag_name((MC_NS, "AlternateContent")))
    {
        let chosen = alternate
            .children()
            .filter(|node| node.has_tag_name((MC_NS, "Choice")))
            .find(|choice| {
                let Some(requires) = choice.attribute("Requires") else {
                    return false;
                };
                let mut prefixes = requires.split_ascii_whitespace().peekable();
                prefixes.peek().is_some()
                    && prefixes.all(|prefix| {
                        choice
                            .lookup_namespace_uri(Some(prefix))
                            .is_some_and(|ns| WORD_NS.contains(&ns))
                    })
            })
            .or_else(|| {
                alternate
                    .children()
                    .find(|node| node.has_tag_name((MC_NS, "Fallback")))
            });
        rejected.extend(
            alternate
                .children()
                .filter(|node| node.is_element() && Some(*node) != chosen)
                .map(|node| node.id()),
        );
    }
    rejected
}

fn hidden(
    node: Node<'_, '_>,
    boundary: Node<'_, '_>,
    ns: &str,
    rejected: &HashSet<NodeId>,
) -> bool {
    rejected.contains(&node.id())
        || node
            .ancestors()
            .skip(1)
            .take_while(|parent| *parent != boundary)
            .any(|parent| {
                rejected.contains(&parent.id())
                    || (parent.is_element()
                        && parent.tag_name().namespace() == Some(ns)
                        && matches!(
                            parent.tag_name().name(),
                            "p" | "del" | "moveFrom" | "drawing" | "pict" | "txbxContent"
                        ))
            })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_text_tabs_and_table_cells_but_not_removed_or_embedded_content() {
        let xml = format!(
            r#"<w:document xmlns:w="{}"><w:body>
          <w:p><w:pPr><w:tabs><w:tab w:pos="720"/></w:tabs></w:pPr><w:r><w:t>Hola</w:t><w:tab/><w:t>🦀</w:t><w:br/><w:t>Más</w:t></w:r><w:del><w:r><w:t>omit</w:t></w:r></w:del></w:p>
          <w:tbl><w:tr><w:tc><w:p><w:r><w:t>Uno</w:t></w:r></w:p></w:tc>
          <w:tc><w:p><w:r><w:t>Dos</w:t></w:r></w:p></w:tc></w:tr></w:tbl>
        </w:body></w:document>"#,
            WORD_NS[0]
        );
        assert_eq!(
            body(&xml).unwrap_or_else(|_| panic!("text")),
            "Hola\t🦀\nMás\nUno\tDos\n"
        );
    }

    #[test]
    fn omits_only_direct_hidden_on_runs() {
        let xml = format!(
            r#"<w:document xmlns:w="{}"><w:body><w:p>
          <w:r><w:rPr><w:vanish/></w:rPr><w:t>skip-a</w:t><w:tab/></w:r>
          <w:r><w:rPr><w:webHidden w:val="on"/></w:rPr><w:br/><w:t>skip-b</w:t></w:r>
          <w:r><w:rPr><w:vanish w:val="false"/></w:rPr><w:t>keep-a</w:t></w:r>
          <w:r><w:rPr><w:webHidden w:val="0"/></w:rPr><w:t>keep-b</w:t></w:r>
          <w:r><w:rPr><w:rPrChange><w:rPr><w:vanish/></w:rPr></w:rPrChange></w:rPr><w:t>keep-c</w:t></w:r>
          </w:p></w:body></w:document>"#,
            WORD_NS[0]
        );
        assert_eq!(
            body(&xml).unwrap_or_else(|_| panic!("text")),
            "keep-akeep-bkeep-c\n"
        );
    }

    #[test]
    fn chooses_one_supported_alternative_or_fallback() {
        let xml = format!(
            r#"<w:document xmlns:w="{}" xmlns:mc="{MC_NS}" xmlns:other="urn:test"><w:body>
          <mc:AlternateContent>
            <mc:Choice Requires="other"><w:p><w:r><w:t>not understood</w:t></w:r></w:p></mc:Choice>
            <mc:Choice Requires="w"><w:p><w:r><w:t>body choice</w:t></w:r></w:p></mc:Choice>
            <mc:Fallback><w:p><w:r><w:t>not selected</w:t></w:r></w:p></mc:Fallback>
          </mc:AlternateContent>
          <w:p><mc:AlternateContent>
            <mc:Choice Requires="w other"><w:r><w:t>not understood</w:t></w:r></mc:Choice>
            <mc:Fallback><w:r><w:t>inline fallback</w:t></w:r></mc:Fallback>
          </mc:AlternateContent></w:p>
          <mc:AlternateContent><mc:Choice Requires="other"><w:p><w:r><w:t>not understood</w:t></w:r></w:p></mc:Choice></mc:AlternateContent>
          </w:body></w:document>"#,
            WORD_NS[0]
        );
        assert_eq!(
            body(&xml).unwrap_or_else(|_| panic!("text")),
            "body choice\ninline fallback\n"
        );
    }

    #[test]
    fn supports_the_strict_namespace() {
        let xml = format!(
            r#"<doc:document xmlns:doc="{}"><doc:body><doc:p><doc:r><doc:t>strict</doc:t></doc:r></doc:p></doc:body></doc:document>"#,
            WORD_NS[1]
        );
        assert_eq!(body(&xml).unwrap_or_else(|_| panic!("strict")), "strict\n");
    }
}
