//! The engine on each supported language: matching on the syntax tree (not text in comments
//! or strings), metavariables, selectors, rewrites with their checks, Vue blocks and CRLF.

use piarc_ast::{FileKind, Lang, Query, RewriteError, Selection, rewrite, search};

fn find(text: &str, lang: Lang, pattern: &str) -> Vec<(usize, String)> {
    let query = Query::new(pattern, None).expect("query");
    let found = search(text, FileKind::Plain(lang), Selection::All, &query, 1000);
    assert!(found.not_compiled.is_empty(), "{:?}", query.compile(lang).err());
    found
        .matches
        .iter()
        .map(|m| (m.line, text[m.start..m.end].to_owned()))
        .collect()
}

fn rewritten(text: &str, lang: Lang, pattern: &str, template: &str) -> String {
    let query = Query::new(pattern, None).expect("query");
    let out = rewrite(text, FileKind::Plain(lang), Selection::All, &query, template).expect("rewrite");
    assert!(out.not_compiled.is_empty(), "{:?}", out.not_compiled);
    out.text
}

#[test]
fn code_matches_but_comments_and_strings_do_not() {
    let ts = r#"// fetchJson(url) in a comment
const note = "fetchJson(url) in a string";
/* fetchJson(other) */
const a = fetchJson(url);
const b = `${fetchJson(inner)}`;
"#;
    let found = find(ts, Lang::TypeScript, "fetchJson($U)");
    assert_eq!(
        found,
        [(4, "fetchJson(url)".to_owned()), (5, "fetchJson(inner)".to_owned())]
    );
    let py = "# legacy_call(x)\ns = 'legacy_call(y)'\nlegacy_call(z)\n\"\"\"legacy_call(doc)\"\"\"\n";
    assert_eq!(find(py, Lang::Python, "legacy_call($A)"), [(3, "legacy_call(z)".to_owned())]);
    let rs = "// old_api(1)\nlet s = \"old_api(2)\";\nlet v = old_api(3);\n";
    assert_eq!(find(rs, Lang::Rust, "old_api($X)"), [(3, "old_api(3)".to_owned())]);
}

#[test]
fn metavariables_capture_and_repeat() {
    let js = "assertEqual(a, a);\nassertEqual(a, b);\nfoo(1, 2, 3);\nfoo();\n";
    // The same name twice must match the same code.
    assert_eq!(find(js, Lang::JavaScript, "assertEqual($X, $X)").len(), 1);
    let query = Query::new("foo($$$ARGS)", None).expect("query");
    let found = search(js, FileKind::Plain(Lang::JavaScript), Selection::All, &query, 100);
    let args: Vec<&str> = found
        .matches
        .iter()
        .map(|m| m.captures[0].text.as_str())
        .collect();
    assert_eq!(args, ["1, 2, 3", ""]);
}

#[test]
fn each_language_matches_calls() {
    let cases: [(Lang, &str, &str, usize); 15] = [
        // Type arguments are part of the call: `parse<number>(s)` is not `parse($A)`.
        (Lang::TypeScript, "let x: number = parse<number>(s);
parse(t);
", "parse($A)", 1),
        (Lang::Tsx, "const v = <App onClick={() => track(1)} />;
", "track($N)", 1),
        (Lang::JavaScript, "const el = <div>{format(x)}</div>;
", "format($V)", 1),
        (Lang::Python, "def f():
    return compute(a, b=1)
", "compute($$$A)", 1),
        (Lang::Rust, "fn f() { let v = compute(a, b); println!(\"{}\", v); }
", "compute($A, $B)", 1),
        (Lang::Go, "package m
func f() { v := compute(a); _ = v }
", "compute($A)", 1),
        (Lang::Java, "class A { void f() { log.info(\"x\"); } }
", "log.info($M)", 1),
        (Lang::Kotlin, "fun f() { val v = repo.find(id)
 println(v) }
", "repo.find($ID)", 1),
        (Lang::CSharp, "class A { void F() { var v = db.Find(id); Console.WriteLine($\"{v}\"); } }
", "db.Find($ID)", 1),
        (Lang::C, "int f(void) { return compute(1, 2); }
", "compute($A, $B)", 1),
        (Lang::Cpp, "int f() { auto v = std::make_unique<Foo>(1); return v->g(); }
", "std::make_unique<$T>($$$A)", 1),
        (Lang::Php, "<?php
function f($id) { return $repo->find($id); }
", "$R->find($ID)", 1),
        (Lang::Ruby, "def show
  @user = User.find(params[:id])
end
", "User.find($ID)", 1),
        (Lang::Swift, "func f() { let v = store.load(id: key); print(v) }
", "store.load(id: $K)", 1),
        (Lang::Bash, "#!/bin/sh
rm -rf \"$dir\"
rm -rf build
", "rm -rf $T", 2),
    ];
    for (lang, text, pattern, count) in cases {
        assert_eq!(find(text, lang, pattern).len(), count, "{} {pattern}", lang.title());
    }
}

#[test]
fn a_selector_matches_a_fragment_in_context() {
    let java = r#"class C {
    @RequestMapping(value = "/a", method = RequestMethod.GET)
    public String a() { return "a"; }
    @RequestMapping(value = "/b", method = RequestMethod.POST)
    public String b() { return "b"; }
}
"#;
    let context = "class X { @RequestMapping(value = $PATH, method = RequestMethod.GET) void m() {} }";
    let query = Query::new(context, Some("annotation")).expect("query");
    let found = search(java, FileKind::Plain(Lang::Java), Selection::All, &query, 100);
    assert_eq!(found.matches.len(), 1, "{:?}", query.compile(Lang::Java).err());
    assert_eq!(found.matches[0].line, 2);
    assert_eq!(found.matches[0].captures[0].text, "\"/a\"");
    let out = rewrite(java, FileKind::Plain(Lang::Java), Selection::All, &query, "@GetMapping($PATH)")
        .expect("rewrite");
    assert!(out.text.contains("    @GetMapping(\"/a\")\n    public String a()"));
    assert!(out.text.contains("@RequestMapping(value = \"/b\", method = RequestMethod.POST)"));
}

#[test]
fn bad_patterns_are_explained() {
    let broken = Query::new("foo(", None).expect("query");
    let why = broken.compile(Lang::TypeScript).expect_err("broken");
    assert!(why.contains("not valid TypeScript"), "{why}");
    let bare = Query::new("$X", None).expect("query");
    assert!(bare.compile(Lang::Python).expect_err("bare").contains("every node"));
    let many = Query::new("a(); b();", None).expect("query");
    assert!(many.compile(Lang::JavaScript).expect_err("many").contains("several"));
    let ok = Query::new("foo($A)", None).expect("query");
    let missing = ok.template(Lang::JavaScript, "bar($B)").err().expect("unknown capture");
    assert!(missing.contains("$B"), "{missing}");
    assert!(Query::new("  ", None).is_err());
}

#[test]
fn rewrites_keep_formatting_and_follow_the_template() {
    let ts = "import { a } from './a';\n\nexport function go() {\n  const r = request.get(url, { timeout: 5 });\n  return r;\n}\n";
    let out = rewritten(ts, Lang::TypeScript, "request.get($U, $O)", "http.get($U, { ...$O, method: 'GET' })");
    assert_eq!(
        out,
        "import { a } from './a';\n\nexport function go() {\n  const r = http.get(url, { ...{ timeout: 5 }, method: 'GET' });\n  return r;\n}\n"
    );
    let py = "def f(items):\n    return len(list(items))\n";
    assert_eq!(rewritten(py, Lang::Python, "len(list($X))", "count($X)"), "def f(items):\n    return count(items)\n");
}

#[test]
fn nested_matches_are_left_for_another_run() {
    let js = "wrap(wrap(x));\n";
    let query = Query::new("wrap($A)", None).expect("query");
    let first = rewrite(js, FileKind::Plain(Lang::JavaScript), Selection::All, &query, "box($A)").expect("first");
    assert_eq!(first.text, "box(wrap(x));\n");
    assert_eq!((first.replacements.len(), first.nested), (1, 1));
    let second = rewrite(&first.text, FileKind::Plain(Lang::JavaScript), Selection::All, &query, "box($A)")
        .expect("second");
    assert_eq!(second.text, "box(box(x));\n");
}

#[test]
fn syntax_errors_stop_a_rewrite() {
    let broken = "const a = old(1);\nfunction (\n";
    let query = Query::new("old($A)", None).expect("query");
    let error = rewrite(broken, FileKind::Plain(Lang::JavaScript), Selection::All, &query, "fresh($A)")
        .expect_err("source has errors");
    assert!(matches!(error, RewriteError::SourceSyntax { line: 2, .. }), "{error:?}");
    // A search still reports the match and the error.
    let found = search(broken, FileKind::Plain(Lang::JavaScript), Selection::All, &query, 10);
    assert_eq!(found.matches.len(), 1);
    assert_eq!(found.syntax.map(|(line, _)| line), Some(2));
    // A template that does not produce code is refused with the line it broke.
    let fine = "const a = old(1);\n";
    let error = rewrite(fine, FileKind::Plain(Lang::JavaScript), Selection::All, &query, "fresh($A")
        .expect_err("result breaks");
    match error {
        RewriteError::ResultSyntax { line, text, .. } => {
            assert_eq!(line, 1);
            assert_eq!(text, "const a = fresh(1;");
        }
        other @ RewriteError::SourceSyntax { .. } => panic!("{other:?}"),
    }
}

#[test]
fn identity_rewrites_change_nothing() {
    let js = "foo(1);\n";
    let query = Query::new("foo($A)", None).expect("query");
    let out = rewrite(js, FileKind::Plain(Lang::JavaScript), Selection::All, &query, "foo($A)").expect("same");
    assert_eq!((out.text.as_str(), out.replacements.len(), out.unchanged), (js, 0, 1));
}

#[test]
fn crlf_files_get_crlf_line_breaks() {
    let ts = "function f() {\r\n  legacy(a);\r\n}\r\n";
    let out = rewritten(ts, Lang::TypeScript, "legacy($A)", "modern(\n    $A,\n  )");
    assert_eq!(out, "function f() {\r\n  modern(\r\n      a,\r\n    );\r\n}\r\n");
}

#[test]
fn vue_script_blocks_are_searched_and_rewritten() {
    let vue = "<template>\n  <button @click=\"save(form)\">{{ $t('save') }}</button>\n</template>\n\n<script setup lang=\"ts\">\nimport { save } from './api'\nconst ok: boolean = save(form)\n</script>\n";
    let query = Query::new("save($F)", None).expect("query");
    let found = search(vue, FileKind::Vue, Selection::All, &query, 10);
    // The template's handler is not script code.
    assert_eq!(found.matches.len(), 1);
    assert_eq!(found.matches[0].line, 7);
    let out = rewrite(vue, FileKind::Vue, Selection::All, &query, "persist($F)").expect("vue");
    assert!(out.text.contains("const ok: boolean = persist(form)\n</script>"));
    assert!(out.text.contains("@click=\"save(form)\""));
    // A JavaScript-only search leaves TypeScript blocks out.
    let js = search(vue, FileKind::Vue, Selection::Lang(Lang::JavaScript), &query, 10);
    assert!(js.matches.is_empty());
}

#[test]
fn positions_are_characters_from_one() {
    let ts = "const 名前 = old(1); old(2);\n";
    let query = Query::new("old($A)", None).expect("query");
    let found = search(ts, FileKind::Plain(Lang::TypeScript), Selection::All, &query, 10);
    let at: Vec<(usize, usize)> = found.matches.iter().map(|m| (m.line, m.column)).collect();
    assert_eq!(at, [(1, 12), (1, 20)]);
}
