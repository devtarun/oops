"""Makes docs/demo.gif from a real run of oops in a temporary folder.

    python docs/make-demo.py        (needs Pillow, and Git Bash on Windows)
"""
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont

REPO = Path(__file__).resolve().parent.parent
OUT = REPO / "docs" / "demo.gif"
WIDTH, PAD, SIZE, LINE = 960, 40, 27, 39
BACK, TEXT, DIM = "#14161b", "#e4e6eb", "#8b909c"
COLORS = {"31": "#ff7b72", "32": "#7ee787", "33": "#e3b341", "36": "#79c0ff"}
FONTS = ["CascadiaMono.ttf", "Menlo.ttc", "DejaVuSansMono.ttf", "consola.ttf"]
BASH = next((b for b in (r"C:\Program Files\Git\bin\bash.exe", shutil.which("bash")) if b and Path(b).exists()), None)


def font():
    for name in FONTS:
        try:
            return ImageFont.truetype(name, SIZE)
        except OSError:
            pass
    sys.exit("No monospace font found")


def record():
    """Runs the commands for real. Returns (typed, output, answer) for each."""
    home = Path(tempfile.mkdtemp(prefix="oops-demo-")).resolve()
    app = home / "my-app"
    files = {".env": "API_KEY=abc\n", "README.md": "# my app\n", "package.json": "{}\n",
             "src/app.js": "start()\n", "src/db.js": "connect()\n", "src/login.js": "login()\n"}
    for name, text in files.items():
        (app / name).parent.mkdir(parents=True, exist_ok=True)
        (app / name).write_text(text, newline="\n")
    # Makes oops believe that it runs in a color terminal, as it would for a person.
    (home / "tty.mjs").write_text(
        "process.stdin.isTTY = process.stdout.isTTY = true; process.stdout.hasColors = () => true;")
    env = {**os.environ, "OOPS_HOME": str(home / ".oops"), "HOME": str(home), "USERPROFILE": str(home)}
    env.pop("NO_COLOR", None)

    def oops(*args, answer=""):
        cmd = ["node", "--import", (home / "tty.mjs").as_uri(), str(REPO / "bin" / "oops.js"), *args]
        r = subprocess.run(cmd, cwd=app, env=env, input=answer, capture_output=True, encoding="utf8", check=True)
        return r.stdout

    def sh(command):
        return subprocess.run([BASH, "-c", command], cwd=app, capture_output=True, encoding="utf8", check=True).stdout

    try:
        steps = [("oops on", oops("on"), None), ("ls -A", sh("ls -AC"), None)]
        time.sleep(3)
        steps += [("rm -rf src .env    # whoops", sh("rm -rf src .env"), None), ("ls -A", sh("ls -AC"), None)]
        time.sleep(3)
        steps += [("oops undo", oops("undo", answer="y\n"), "y"), ("ls -A", sh("ls -AC"), None)]
        for name, text in files.items():
            assert (app / name).read_text() == text, f"{name} did not come back"
        return steps
    finally:
        oops("off", "--forget", "-y")
        time.sleep(1)
        shutil.rmtree(home, ignore_errors=True)


def spans(line):
    """Splits a line with color codes into (text, color)."""
    color, out = TEXT, []
    for part in re.split(r"(\x1b\[[0-9;]*[A-Za-z])", line):
        code = re.fullmatch(r"\x1b\[([0-9;]*)m", part)
        if code:
            color = COLORS.get(code[1], DIM if code[1] == "2" else TEXT)
        elif part and not part.startswith("\x1b"):
            out.append((part, color))
    return out


def main():
    face = font()
    char = face.getlength("M")
    steps = record()
    frames, lines = [], []
    rows = sum(1 + len(out.rstrip("\n").split("\n")) if out.strip() else 1 for _, out, _ in steps) + len(steps) - 1
    height = PAD * 2 + rows * LINE

    def shoot(ms, cursor=True):
        image = Image.new("RGB", (WIDTH, height), BACK)
        draw = ImageDraw.Draw(image)
        x = PAD
        for i, line in enumerate(lines):
            x = PAD
            for text, color in line:
                draw.text((x, PAD + i * LINE), text, font=face, fill=color)
                x += char * len(text)
        if cursor:
            y = PAD + (len(lines) - 1) * LINE
            draw.rectangle((x, y + 3, x + char - 2, y + LINE - 6), fill=DIM)
        frames.append((image, ms))

    def type_in(prefix, text, pause):
        lines[-1] = prefix
        shoot(pause)
        command, hash_, comment = text.partition("#")
        for n in range(1, len(text) + 1):
            lines[-1] = prefix + [(text[:n][:len(command)], TEXT), (text[:n][len(command):], DIM)]
            shoot(50)
        frames[-1] = (frames[-1][0], 450)

    for number, (command, output, answer) in enumerate(steps):
        lines.append([])
        type_in([("$ ", COLORS["32"])], command, 500)
        for line in output.rstrip("\n").split("\n") if output.strip() else []:
            before, asked, after = line.partition("[y/N] ")
            if asked and answer:
                lines.append([])
                type_in(spans(before + asked), answer, 1700)
            else:
                lines.append(spans(line))
        if number < len(steps) - 1:
            lines.append([])
        shoot(1300 if output.strip() else 300, cursor=False)
    frames[-1] = (frames[-1][0], 4500)

    palette = frames[-1][0].quantize(64, dither=Image.Dither.NONE)
    small = [image.quantize(palette=palette, dither=Image.Dither.NONE) for image, _ in frames]
    small[0].save(OUT, save_all=True, append_images=small[1:], duration=[ms for _, ms in frames], loop=0, optimize=True)
    print(f"{OUT.name}: {len(frames)} frames, {sum(ms for _, ms in frames) / 1000:.1f} s, {OUT.stat().st_size / 1000:.0f} KB")


main()
