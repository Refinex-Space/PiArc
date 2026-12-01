---
name: piarc-slides
description: Review slide content and speaker notes, create an editable PowerPoint deck, or revise wording in an existing PPTX.
---
Read the slide-numbered view of an attached PPT or PPTX. Summarize slide text separately from speaker notes. Quote the slide number when citing a claim. Diagrams and charts may require visual inspection, particularly when labels alone cannot establish a relationship.

To build an editable deck use `${PIARC_OFFICE_TOOL}` through the session shell as `author recipe.json output.pptx`. Use `{"kind":"presentation","slides":[{"title":"Decision","points":["What changes","Why it matters"]}]}`. Preserve each slide's purpose and choose a short title that conveys its conclusion. For targeted revisions to a supplied deck use `{"kind":"replace","source":"input.pptx","find":"old wording","replacement":"new wording"}`. Save under a new name. Reopen it, verify slide order, notes and target text, and inspect slides visually when claiming layout fidelity.

For a structured Markdown source, use `{"kind":"markdown","source":"outline.md"}` and a new .pptx output. A legacy PPT file can be converted with `{"kind":"modernize","source":"original.ppt"}`. Check the resulting structure and compare consequential values or text before editing it. Conversion through a document model may lose unsupported formatting or embedded objects.

For a project file referenced by path, the same utility supports `inspect FILE START_LINE LINE_COUNT` and `find FILE LITERAL MAX_MATCHES`. Results carry extraction line numbers. Use anchors from the returned text when citing a sheet, slide or page. These shell operations follow the session permission policy.
