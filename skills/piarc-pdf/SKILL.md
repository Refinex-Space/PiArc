---
name: piarc-pdf
description: Read and cite PDF pages, diagnose missing text in scans, or produce a PDF containing a selected set of original pages.
---
Use Read with a narrow pages range on the attached snapshot. Identify pages by their position in the file, starting at one; printed page labels can differ. If a scanned page has no usable text, obtain a visual or OCR reading before making claims about its contents. Check figures against the rendered page when the conclusion depends on placement or scale.

To retain selected original pages, run the bundled utility `${PIARC_OFFICE_TOOL}` through the session shell as `author recipe.json output.pdf`. For example, `{"kind":"pdfPages","source":"input.pdf","pages":[1,3,4]}` keeps those pages in original order. Use the source PDF, not its extracted text. Save separately and verify the output page count and a distinctive passage from each boundary page. Do not treat deleting text from an extracted view or painting over a page as redaction.

For a project file referenced by path, the same utility supports `inspect FILE START_LINE LINE_COUNT` and `find FILE LITERAL MAX_MATCHES`. Results carry extraction line numbers. Use anchors from the returned text when citing a sheet, slide or page. These shell operations follow the session permission policy.
