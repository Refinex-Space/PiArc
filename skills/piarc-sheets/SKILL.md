---
name: piarc-sheets
description: Inspect Excel sheets and cell ranges, check numbers and formulas, and create or revise a native XLSX workbook.
---
Locate the sheet and cell addresses in the attachment's readable view. Retain units, dates, denominators and missing values. The text beside a formula is its stored result, which may be absent or stale. Read the precedent cells before reporting a calculated value. Cite a range such as Revenue!B2:E2.

Use the bundled utility `${PIARC_OFFICE_TOOL}` through the session shell: `author recipe.json output.xlsx`. A recipe for a new workbook is `{"kind":"workbook","sheets":[{"name":"Revenue","rows":[["Units","Price","Revenue"],[2,12,{"formula":"A2*B2"}]]}]}`. Use numbers for quantities and strings for identifiers with leading zeroes. To revise one cell in a template, use `{"kind":"cell","source":"input.xlsx","sheet":1,"address":"B2","value":14}`. Sheet numbers start at one. Save to a new file, inspect the changed cell and nearby totals, and distinguish an independently verified value from a workbook recalculation.

For a structured Markdown source, use `{"kind":"markdown","source":"outline.md"}` and a new .xlsx output. A legacy XLS file can be converted with `{"kind":"modernize","source":"original.xls"}`. Check the resulting structure and compare consequential values or text before editing it. Conversion through a document model may lose unsupported formatting or embedded objects.

For a project file referenced by path, the same utility supports `inspect FILE START_LINE LINE_COUNT` and `find FILE LITERAL MAX_MATCHES`. Results carry extraction line numbers. Use anchors from the returned text when citing a sheet, slide or page. These shell operations follow the session permission policy.
