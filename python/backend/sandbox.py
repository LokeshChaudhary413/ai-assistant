"""Workspace sandbox: every file/command path is constrained to allowed_root."""
from __future__ import annotations

import os
import re
import subprocess
from pathlib import Path
from typing import Iterable

SECRET_NAME_PREFIXES = (".env", "secret", "credentials", "credential", "id_rsa", "id_ed25519", "id_ecdsa", ".gitconfig", ".npmrc", ".netrc", ".pypirc", ".git-credentials")
SECRET_NAME_SUFFIXES = (".pem", ".key", ".p12", ".pfx", ".jks", ".keystore")
SECRET_NAMES = {"known_hosts", "authorized_keys"}
BLOCKED_PATH_PARTS = {".git", ".aws", ".ssh"}
SECRET_CONTENT_MARKERS = ("BEGIN PRIVATE KEY", "BEGIN RSA PRIVATE KEY", "BEGIN OPENSSH PRIVATE KEY")


class SandboxViolation(PermissionError):
    pass


def _arg_escapes(arg: str, allow_absolute: bool = False) -> bool:
    text = str(arg)
    if not allow_absolute and (text.startswith("/") or text.startswith("\\") or re.match(r"^[A-Za-z]:", text)):
        return True
    return ".." in re.split(r"[\\/]", text)


def _shell_command_escapes(command: str) -> bool:
    if re.search(r"(?:^|[\s\"'=])/(?:[^\s\"']*)", command):
        return True
    return bool(re.search(r"(?:^|\s)\.\.(?:/|\s|$)", command))


class WorkspaceSandbox:
    def __init__(self, allowed_root: str | Path):
        self.allowed_root = Path(allowed_root).resolve()
        if not self.allowed_root.exists() or not self.allowed_root.is_dir():
            raise SandboxViolation(f"Workspace does not exist or is not a directory: {allowed_root}")

    def _is_secret_path(self, path: Path) -> bool:
        name = path.name.lower()
        if name.startswith(SECRET_NAME_PREFIXES) or name.endswith(SECRET_NAME_SUFFIXES):
            return True
        if name in SECRET_NAMES:
            return True
        if any(part in BLOCKED_PATH_PARTS for part in path.parts):
            return True
        try:
            if path.is_file() and path.stat().st_size <= 1024 * 1024:
                head = path.read_bytes()[:4096]
                if any(marker.encode() in head for marker in SECRET_CONTENT_MARKERS):
                    return True
        except OSError:
            pass
        return False

    def resolve(self, rel_path: str) -> Path:
        if rel_path is None:
            raise SandboxViolation("A path is required.")
        text = str(rel_path).strip()
        if not text or text.startswith("/") or text.startswith("\\") or re.match(r"^[A-Za-z]:", text):
            raise SandboxViolation(f"Path must be workspace-relative: {rel_path!r}")
        candidate = (self.allowed_root / text).resolve()
        if not candidate.is_relative_to(self.allowed_root):
            raise SandboxViolation(f"Path escapes the workspace: {rel_path!r}")
        if self._is_secret_path(candidate):
            raise SandboxViolation(f"Refusing to access sensitive file: {rel_path!r}")
        return candidate

    def read_text(self, rel_path: str, encoding: str = "utf-8") -> str:
        return self.resolve(rel_path).read_text(encoding=encoding)

    def read_bytes(self, rel_path: str) -> bytes:
        return self.resolve(rel_path).read_bytes()

    def write_text(self, rel_path: str, content: str, encoding: str = "utf-8") -> Path:
        target = self.resolve(rel_path)
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(content, encoding=encoding)
        return target

    def exists(self, rel_path: str) -> bool:
        try:
            return self.resolve(rel_path).exists()
        except SandboxViolation:
            return False

    def is_dir(self, rel_path: str) -> bool:
        try:
            return self.resolve(rel_path).is_dir()
        except SandboxViolation:
            return False

    def listdir(self, rel_path: str = ".") -> list[str]:
        return sorted(p.name for p in self.resolve(rel_path).iterdir())

    def search(self, rel_path: str, pattern: str, max_results: int = 50) -> list[dict]:
        """Regex/keyword search within a directory, respecting the sandbox."""
        try:
            root = self.resolve(rel_path)
        except SandboxViolation:
            return []
        regex = re.compile(pattern, re.IGNORECASE)
        results: list[dict] = []
        for path in root.rglob("*"):
            if not path.is_file():
                continue
            if self._is_secret_path(path):
                continue
            try:
                for lineno, line in enumerate(path.read_text(encoding="utf-8", errors="ignore").splitlines(), start=1):
                    if regex.search(line):
                        results.append({"file": str(path.relative_to(self.allowed_root)), "line": lineno, "text": line})
                        if len(results) >= max_results:
                            return results
            except (OSError, UnicodeError):
                continue
        return results

    def run_command(self, argv: Iterable[str], cwd_rel: str = ".") -> dict:
        args = list(argv)
        if not args:
            raise SandboxViolation("A command is required.")
        if _arg_escapes(args[0], allow_absolute=True):
            raise SandboxViolation(f"Command executable escapes the workspace: {args[0]!r}")
        for arg in args[1:]:
            if _arg_escapes(arg):
                raise SandboxViolation(f"Command argument escapes the workspace: {arg!r}")
        if len(args) > 2 and Path(args[0]).name in {"sh", "bash", "zsh", "dash", "cmd", "powershell", "pwsh"}:
            flag_index = next(
                (i for i, arg in enumerate(args[1:], start=1) if arg in {"-c", "/c"} or (arg.startswith("-c") and len(arg) <= 4)),
                None,
            )
            if flag_index is not None and flag_index + 1 < len(args) and _shell_command_escapes(args[flag_index + 1]):
                raise SandboxViolation("Shell command escapes the workspace.")
        cwd = self.resolve(cwd_rel) if cwd_rel not in ("", ".") else self.allowed_root
        if not cwd.is_dir():
            raise SandboxViolation(f"Command working directory is not a directory: {cwd_rel!r}")
        try:
            proc = subprocess.run(args, cwd=str(cwd), capture_output=True, text=True, timeout=120, check=False)
            return {"stdout": proc.stdout, "stderr": proc.stderr, "code": proc.returncode}
        except FileNotFoundError as exc:
            return {"stdout": "", "stderr": str(exc), "code": 127}
        except subprocess.TimeoutExpired:
            return {"stdout": "", "stderr": "Command timed out.", "code": 124}