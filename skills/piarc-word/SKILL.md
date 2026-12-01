---
name: piarc-word
description: Analyze a Word attachment, draft a DOCX, or make a targeted text revision while retaining its document structure.
---
For an attached DOC or DOCX, read its extracted view by section. When reporting a finding, quote a short passage and identify its heading or table. Distinguish author text from comments and deleted text. For layout-sensitive questions, use a rendered copy when a renderer is available.

For editable output, the bundled Office utility is `${PIARC_OFFICE_TOOL}`. Write a UTF-8 JSON recipe in the workspace. Run the utility through the session shell as `author recipe.json output.docx`, using a new output filename. A new document takes `{"kind":"word","title":"Review","paragraphs":["First paragraph","Second paragraph"]}`. To change wording in an existing DOCX use `{"kind":"replace","source":"input.docx","find":"exact old wording","replacement":"revised wording"}`. This copies the package and changes matching text. Verify match counts first if the wording occurs more than once. Keep a supplied template as the starting package when its styles matter. Reopen the result and inspect the affected paragraphs. Text verification alone cannot establish pagination, font substitution, revision tracking, or visual fidelity.

For a structured Markdown source, use `{"kind":"markdown","source":"outline.md"}` and a new .docx output. A legacy DOC file can be converted with `{"kind":"modernize","source":"original.doc"}`. Check the resulting structure and compare consequential values or text before editing it. Conversion through a document model may lose unsupported formatting or embedded objects.

For a project file referenced by path, the same utility supports `inspect FILE START_LINE LINE_COUNT` and `find FILE LITERAL MAX_MATCHES`. Results carry extraction line numbers. Use anchors from the returned text when citing a sheet, slide or page. These shell operations follow the session permission policy.
