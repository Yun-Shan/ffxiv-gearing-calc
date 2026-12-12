"""Recompute the two WAR witnesses in four fixed numerical buff scenarios."""
from fractions import Fraction
from hashlib import sha256
from pathlib import Path
import runpy
import sys
from tempfile import TemporaryDirectory
from zipfile import ZipFile


def score_pair(axis, event, panel_a, panel_b, technical, devilment):
    totals = [Fraction(), Fraction()]
    cells = set()
    rows = [row for row in axis["rows"] if row["selected"]]
    assert len(rows) == 100
    buffed = [row for row in rows if row["milliDamageMultiplier"] == 1155]
    assert len(buffed) == 19 and sum(row["forceDhit"] for row in buffed) == 7
    for source in rows:
        row = source.copy()
        covered = row["milliDamageMultiplier"] == 1155
        expected = 200 if covered else 0
        assert row["critBonusPermille"] == row["directBonusPermille"] == expected
        assert row["forceCrit"] == row["forceDhit"]
        if covered and not technical:
            row["milliDamageMultiplier"] = 1100
        if not devilment:
            row["critBonusPermille"] = row["directBonusPermille"] = 0
        cells.add((row["potency"], row["auto"], row["forceDhit"], row["critBonusPermille"]))
        for index, panel in enumerate((panel_a, panel_b)):
            totals[index] += event(row, panel)
    a, b = (value / 125 for value in totals)
    return len(cells), a, b


def main():
    if not __debug__:
        raise RuntimeError("Enable assertions")
    repo = Path(sys.argv[1]).resolve()
    package = repo / "docs/research/战士2.47完整装备池复核包.zip"
    digest = "b6e29c3057b477eff447d98a1a1ceff110e36ffd8f89f1b84c87fcff1029f636"
    assert sha256(package.read_bytes()).hexdigest() == digest
    output_root = repo / ".tmp"
    output_root.mkdir(exist_ok=True)
    with TemporaryDirectory(dir=output_root) as tmp, ZipFile(package) as archive:
        for name in ("axis/score.py", "axis/axis.json"):
            archive.extract(name, tmp)
        api = runpy.run_path(str(Path(tmp) / "axis/score.py"))
        lines = archive.read("search/certrows-7500.txt").splitlines()
        keys = ("STR", "PDMG", "TEN", "DET", "CRT", "DHT", "SKS")
        panels = []
        for index in (301, 133):
            columns = list(map(int, lines[index].split()))
            assert columns[0] == 49240
            panels.append(dict(zip(keys, columns[-7:], strict=True), DLY=3360))
        expected = {
            (False, False): "-0.1714140942894",
            (True, False): "-0.17408448070392",
            (False, True): "0.0513249061506",
            (True, True): "0.05979146975808",
        }
        for (tech, dev), difference in expected.items():
            cells, a, b = score_pair(api["axis"], api["event"], *panels, tech, dev)
            assert cells == (21 if dev else 12) and a-b == Fraction(difference)
            print(tech, dev, cells, a, b, difference)


if __name__ == "__main__":
    main()
