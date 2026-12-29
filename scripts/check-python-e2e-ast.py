#!/usr/bin/env python3
"""Static AST gate for E2E Python modules: syntax and undefined free-variable check."""

from __future__ import annotations

import ast
import builtins
from pathlib import Path
import sys

BUILTIN_NAMES = set(dir(builtins)) | {
    "__name__",
    "__file__",
    "__doc__",
    "__package__",
    "__spec__",
    "__cached__",
    "__loader__",
    "__builtins__",
    "__annotations__",
}
COMPREHENSION_NODES = (ast.ListComp, ast.SetComp, ast.DictComp, ast.GeneratorExp)


def _display_path(path: Path) -> str:
    try:
        return path.resolve().relative_to(Path.cwd().resolve()).as_posix()
    except ValueError:
        return path.as_posix()


def _collect_target_names(target: ast.AST, out: set[str]) -> None:
    if isinstance(target, ast.Name):
        out.add(target.id)
    elif isinstance(target, (ast.Tuple, ast.List)):
        for elt in target.elts:
            _collect_target_names(elt, out)
    elif isinstance(target, ast.Starred):
        _collect_target_names(target.value, out)


def _collect_pattern_names(pattern: ast.AST, out: set[str]) -> None:
    if isinstance(pattern, ast.MatchAs):
        if pattern.name:
            out.add(pattern.name)
        if pattern.pattern:
            _collect_pattern_names(pattern.pattern, out)
    elif isinstance(pattern, ast.MatchStar) and pattern.name:
        out.add(pattern.name)
    elif isinstance(pattern, ast.MatchMapping):
        if pattern.rest:
            out.add(pattern.rest)
        for sub in pattern.patterns:
            _collect_pattern_names(sub, out)
    elif isinstance(pattern, ast.MatchSequence):
        for sub in pattern.patterns:
            _collect_pattern_names(sub, out)
    elif isinstance(pattern, ast.MatchOr):
        for sub in pattern.patterns:
            _collect_pattern_names(sub, out)
    elif isinstance(pattern, ast.MatchClass):
        for sub in pattern.patterns:
            _collect_pattern_names(sub, out)
        for sub in pattern.kwd_patterns:
            _collect_pattern_names(sub, out)


def _collect_walrus_names(node: ast.AST, out: set[str]) -> None:
    if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef, ast.Lambda)):
        return
    if isinstance(node, ast.NamedExpr) and isinstance(node.target, ast.Name):
        out.add(node.target.id)
    for child in ast.iter_child_nodes(node):
        _collect_walrus_names(child, out)


def _has_future_annotations(tree: ast.Module) -> bool:
    for stmt in tree.body:
        if isinstance(stmt, ast.Expr) and isinstance(stmt.value, ast.Constant) and isinstance(stmt.value.value, str):
            continue
        if isinstance(stmt, ast.ImportFrom) and stmt.module == "__future__":
            if any(alias.name == "annotations" for alias in stmt.names):
                return True
            continue
        break
    return False


def _has_star_import(body: list[ast.stmt]) -> bool:
    def visit(node: ast.AST) -> bool:
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef, ast.Lambda)):
            return False
        if isinstance(node, ast.ImportFrom) and any(alias.name == "*" for alias in node.names):
            return True
        return any(visit(child) for child in ast.iter_child_nodes(node))

    return any(visit(stmt) for stmt in body)


def _gather_scope_bindings(body: list[ast.stmt]) -> tuple[set[str], set[str], set[str]]:
    defs: set[str] = set()
    globals_decl: set[str] = set()
    nonlocals_decl: set[str] = set()

    def visit(node: ast.AST) -> None:
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
            defs.add(node.name)
            return
        if isinstance(node, ast.Lambda):
            # PEP 572: default expressions execute in the enclosing scope
            for default in list(node.args.defaults) + [
                d for d in node.args.kw_defaults if d is not None
            ]:
                _collect_walrus_names(default, defs)
            return
        if isinstance(node, COMPREHENSION_NODES):
            # PEP 572: walrus expressions inside comprehensions bind in the enclosing non-comprehension scope
            for child in ast.iter_child_nodes(node):
                _collect_walrus_names(child, defs)
            return
        if isinstance(node, ast.Global):
            globals_decl.update(node.names)
        elif isinstance(node, ast.Nonlocal):
            nonlocals_decl.update(node.names)
        elif isinstance(node, ast.Import):
            for alias in node.names:
                defs.add(alias.asname or alias.name.split(".")[0])
        elif isinstance(node, ast.ImportFrom):
            for alias in node.names:
                if alias.name != "*":
                    defs.add(alias.asname or alias.name)
        elif isinstance(node, ast.Assign):
            for target in node.targets:
                _collect_target_names(target, defs)
        elif isinstance(node, ast.AnnAssign):
            if node.value is not None:
                _collect_target_names(node.target, defs)
        elif isinstance(node, ast.NamedExpr):
            _collect_target_names(node.target, defs)
        elif isinstance(node, (ast.For, ast.AsyncFor)):
            _collect_target_names(node.target, defs)
        elif isinstance(node, (ast.With, ast.AsyncWith)):
            for item in node.items:
                if item.optional_vars is not None:
                    _collect_target_names(item.optional_vars, defs)
        elif isinstance(node, ast.ExceptHandler):
            if node.name:
                defs.add(node.name)
        elif isinstance(node, ast.Match):
            for case in node.cases:
                _collect_pattern_names(case.pattern, defs)
        for child in ast.iter_child_nodes(node):
            visit(child)

    for stmt in body:
        visit(stmt)
    return (defs - globals_decl - nonlocals_decl), globals_decl, nonlocals_decl


def _add_arg_names(args: ast.arguments, defs: set[str]) -> None:
    for arg in list(args.posonlyargs) + list(args.args) + list(args.kwonlyargs):
        defs.add(arg.arg)
    if args.vararg:
        defs.add(args.vararg.arg)
    if args.kwarg:
        defs.add(args.kwarg.arg)


def check_file(path: Path) -> list[str]:
    label = _display_path(path)
    try:
        source = path.read_text(encoding="utf-8")
        tree = ast.parse(source, filename=label)
        compile(tree, label, "exec")
    except SyntaxError as exc:
        line = exc.lineno or 1
        return [f"[e2e-py-syntax] {label}:{line} {exc.msg}"]
    except OSError as exc:
        return [f"[e2e-py-syntax] {label}:1 {exc}"]

    defer_annotations = _has_future_annotations(tree)
    errors: list[str] = []

    def walk_scope(
        body: list[ast.stmt],
        outer_scopes: list[set[str]],
        kind: str = "module",
        args: ast.arguments | None = None,
        outer_has_star_import: bool = False,
    ) -> None:
        has_star_import = outer_has_star_import or _has_star_import(body)
        local_defs, globals_decl, nonlocals_decl = _gather_scope_bindings(body)
        if kind == "func" and args is not None:
            _add_arg_names(args, local_defs)

        enclosing_defs = set().union(*outer_scopes) if outer_scopes else set()
        # Class body scopes are invisible to nested functions and lambdas in Python
        nested_outer = outer_scopes if kind == "class" else outer_scopes + [local_defs]
        visible = enclosing_defs | local_defs | BUILTIN_NAMES
        mod_scope = outer_scopes[0] if outer_scopes else local_defs
        nonlocal_visible = set().union(*outer_scopes[1:]) if len(outer_scopes) > 1 else set()

        def check_annotations(fn_args: ast.arguments, returns: ast.AST | None, cur_visible: set[str], cur_nested_outer: list[set[str]], comp_defs: set[str] | None) -> None:
            if defer_annotations:
                return
            for arg in list(fn_args.posonlyargs) + list(fn_args.args) + list(fn_args.kwonlyargs):
                if arg.annotation is not None:
                    check_expr(arg.annotation, cur_visible, cur_nested_outer, comp_defs)
            if fn_args.vararg and fn_args.vararg.annotation is not None:
                check_expr(fn_args.vararg.annotation, cur_visible, cur_nested_outer, comp_defs)
            if fn_args.kwarg and fn_args.kwarg.annotation is not None:
                check_expr(fn_args.kwarg.annotation, cur_visible, cur_nested_outer, comp_defs)
            if returns is not None:
                check_expr(returns, cur_visible, cur_nested_outer, comp_defs)

        def check_expr(
            node: ast.AST | None,
            cur_visible: set[str],
            cur_nested_outer: list[set[str]],
            comp_defs: set[str] | None = None,
        ) -> None:
            if node is None:
                return
            if isinstance(node, ast.Name) and isinstance(node.ctx, ast.Load):
                if has_star_import:
                    return
                name = node.id
                if name in globals_decl:
                    if name not in mod_scope and name not in BUILTIN_NAMES:
                        errors.append(f"[e2e-py-undef] {label}:{node.lineno} undefined global '{name}'")
                elif name in nonlocals_decl:
                    if name not in nonlocal_visible:
                        errors.append(f"[e2e-py-undef] {label}:{node.lineno} undefined nonlocal '{name}'")
                elif comp_defs is not None and name in comp_defs:
                    return
                elif name not in cur_visible:
                    errors.append(f"[e2e-py-undef] {label}:{node.lineno} undefined name '{name}'")
                return
            if isinstance(node, ast.AugAssign):
                if isinstance(node.target, ast.Name):
                    name = node.target.id
                    if (
                        not has_star_import
                        and kind == "func"
                        and name not in local_defs
                        and name not in globals_decl
                        and name not in nonlocals_decl
                        and name in cur_visible
                    ):
                        errors.append(
                            f"[e2e-py-undef] {label}:{node.target.lineno} unbound local '{name}'"
                        )
                    else:
                        check_expr(
                            ast.copy_location(ast.Name(id=name, ctx=ast.Load()), node.target),
                            cur_visible,
                            cur_nested_outer,
                            comp_defs,
                        )
                else:
                    check_expr(node.target, cur_visible, cur_nested_outer, comp_defs)
                check_expr(node.value, cur_visible, cur_nested_outer, comp_defs)
                return
            if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
                for dec in node.decorator_list:
                    check_expr(dec, cur_visible, cur_nested_outer, comp_defs)
                for default in list(node.args.defaults) + [
                    d for d in node.args.kw_defaults if d is not None
                ]:
                    check_expr(default, cur_visible, cur_nested_outer, comp_defs)
                check_annotations(node.args, node.returns, cur_visible, cur_nested_outer, comp_defs)
                walk_scope(
                    node.body,
                    cur_nested_outer,
                    kind="func",
                    args=node.args,
                    outer_has_star_import=has_star_import,
                )
                return
            if isinstance(node, ast.ClassDef):
                for dec in node.decorator_list:
                    check_expr(dec, cur_visible, cur_nested_outer, comp_defs)
                for base in node.bases:
                    check_expr(base, cur_visible, cur_nested_outer, comp_defs)
                for kw in node.keywords:
                    check_expr(kw.value, cur_visible, cur_nested_outer, comp_defs)
                walk_scope(
                    node.body,
                    cur_nested_outer,
                    kind="class",
                    outer_has_star_import=has_star_import,
                )
                return
            if isinstance(node, ast.Lambda):
                for default in list(node.args.defaults) + [
                    d for d in node.args.kw_defaults if d is not None
                ]:
                    check_expr(default, cur_visible, cur_nested_outer, comp_defs)
                lambda_defs: set[str] = set()
                _add_arg_names(node.args, lambda_defs)
                _collect_walrus_names(node.body, lambda_defs)
                check_expr(node.body, cur_visible | lambda_defs, cur_nested_outer + [lambda_defs], comp_defs)
                return
            if isinstance(node, COMPREHENSION_NODES):
                cdefs = set(comp_defs) if comp_defs else set()
                for idx, gen in enumerate(node.generators):
                    check_expr(
                        gen.iter,
                        cur_visible | cdefs,
                        cur_nested_outer + [cdefs],
                        cdefs if idx > 0 else comp_defs,
                    )
                    _collect_target_names(gen.target, cdefs)
                    for cond in gen.ifs:
                        check_expr(cond, cur_visible | cdefs, cur_nested_outer + [cdefs], cdefs)
                if isinstance(node, ast.DictComp):
                    check_expr(node.key, cur_visible | cdefs, cur_nested_outer + [cdefs], cdefs)
                    check_expr(node.value, cur_visible | cdefs, cur_nested_outer + [cdefs], cdefs)
                else:
                    check_expr(node.elt, cur_visible | cdefs, cur_nested_outer + [cdefs], cdefs)
                return
            if isinstance(node, ast.AnnAssign):
                if not defer_annotations:
                    check_expr(node.annotation, cur_visible, cur_nested_outer, comp_defs)
                check_expr(node.value, cur_visible, cur_nested_outer, comp_defs)
                return
            for child in ast.iter_child_nodes(node):
                check_expr(child, cur_visible, cur_nested_outer, comp_defs)

        for stmt in body:
            check_expr(stmt, visible, nested_outer)

    walk_scope(tree.body, [], kind="module")
    return errors


def _collect_targets(raw_args: list[str]) -> list[Path]:
    targets = [Path(arg) for arg in raw_args] if raw_args else [Path("scripts/e2e")]
    files: list[Path] = []
    for target in targets:
        if target.is_dir():
            files.extend(
                sorted(
                    p for p in target.rglob("*.py") if "__pycache__" not in p.parts
                )
            )
        elif target.is_file() and target.suffix == ".py":
            files.append(target)
    return sorted(set(files))


def main(argv: list[str] | None = None) -> int:
    raw_args = sys.argv[1:] if argv is None else argv
    files = _collect_targets(raw_args)
    failures: list[str] = []
    for file_path in files:
        failures.extend(check_file(file_path))
    if failures:
        sys.stderr.write("\n".join(failures) + "\n")
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
