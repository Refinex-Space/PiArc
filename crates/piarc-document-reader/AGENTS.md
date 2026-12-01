# Document reader

Core invokes this executable with a supported Office extension, supplies a single document through stdin and consumes bounded UTF-8 output. Keep this entry point independent of filesystem paths and shell commands. Core owns concurrency, deadline, cancellation and storage. The parser's memory budget is an application limit, not an OS sandbox.

The separate shell entry points are used by the four shipped document skills. `inspect` and `find` read a user-specified workspace document. `author` accepts a JSON recipe and publishes a new output file. Preserve the source and reject an existing output. Add corresponding skill guidance and a read-back test when adding a recipe.

Run `cargo test -p piarc-document-reader` and `cargo clippy -p piarc-document-reader --all-targets -- -D warnings`. The desktop packaging integration and contract are recorded in ADR-0126.
