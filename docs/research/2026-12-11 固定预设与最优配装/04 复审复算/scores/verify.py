"""Read archived JSON directly, independently score fixed samples and verify point bounds."""
from argparse import ArgumentParser
from collections import Counter, defaultdict
from fractions import Fraction as Q
from hashlib import sha256
from itertools import combinations
from pathlib import Path
from zipfile import ZipFile
import json
import math

if not __debug__:
    raise RuntimeError("Assertions must be enabled")
parser = ArgumentParser()
parser.add_argument("research", type=Path, help="docs/research directory containing both original ZIPs")
parser.add_argument("bounds", type=Path, help="axis-search-bounds-repro directory or original ZIP")
parser.add_argument("--complete", type=Path, help="optional LF or CRLF copy of complete.txt")
opt = parser.parse_args()


def checked(path, digest):
    assert sha256(path.read_bytes()).hexdigest() == digest, path
    return ZipFile(path)


roster = checked(opt.research / "全职业同轴配装复核包.zip",
                 "a6171e2585fff920d4b3acb501cb5ad0ab7ce071cf7d2345a379b1b1246e5629")
war = checked(opt.research / "战士2.47完整装备池复核包.zip",
              "b6e29c3057b477eff447d98a1a1ceff110e36ffd8f89f1b84c87fcff1029f636")
if opt.bounds.is_dir():
    digest = sha256()
    for name in sorted(p.relative_to(opt.bounds).as_posix() for p in opt.bounds.rglob("*") if p.is_file()):
        digest.update(name.encode() + b"\0" + sha256((opt.bounds / name).read_bytes()).digest())
    assert digest.hexdigest() == "f59baf1242244d54a24603c36065eb394e560e3a8e4980f98095a362c5d94a11", opt.bounds
    bounds = None
else:
    bounds = checked(opt.bounds, "c1396df880d37513c057c9f913b40a15b7ac4a9cb04691257017447e6927be11")


def read(name):
    return json.loads(roster.read(f"axis-universal/roster/gear/{name}.json"), parse_float=Q)


def expected(name):
    path = f"expected/{name}.json"
    return json.loads((opt.bounds / path).read_bytes() if bounds is None else bounds.read(path))


gear = {j["jobId"]: j for j in read("sets")["jobs"]}
jobs = {j["jobId"]: j for f in ("replays", "slices", "shell-scored")
        for j in read(f)["job"] if j.get("candidates")}
jobs["MNK"] = read("mnk-frozen")
oracle = {v["job"]: v for v in read("exact-dps-oracle")["jobs"]}
bound = {r["job"]: r for r in expected("bound21")["per_job"]}
compressed = {r["job"]: r for r in expected("compression")}
assert len(jobs) == 21 and jobs.keys() == oracle.keys() == bound.keys() == compressed.keys()


def events(j, c):
    # Use the simulator's own admitted direct hits and ticks, not the Python parser.
    if j == "MNK":
        assert all(not r.get("dot") for r in c["rows"])
        yield from ((r, False) for r in c["rows"]
                    if 0 <= r["land"] < jobs[j]["seconds"] and (r["potency"] or 0) > 0)
    else:
        yield from ((r, False) for r in c["compiled"]["direct"])
        yield from ((r, True) for r in c["compiled"]["ticks"])


def key(r, dot):
    m, a, b = (r["effect"][k] for k in ("m", "alpha", "beta"))
    assert m > 0 and abs(round(m*10000) - m*10000) < Q(1, 10**10)
    assert a*1000 % 1 == b*1000 % 1 == 0
    p = r["potency"]
    assert p > 0 and p*100 % 1 == 0
    aa = r["attackType"] == "Auto-attack"
    alt = tuple(sorted(r.get("scalings", []))) if not dot else ()
    speed = ""
    if aa or "Add Skill Speed Multiplier" in alt:
        speed = "SKS"
    elif dot:
        speed = "SKS" if r["attackType"] == "Weaponskill" else "SPS"
    k = (aa, speed, alt, int(not dot and r["crit"]), int(not dot and r["dhit"]),
         int(a*1000), int(b*1000))
    return k, p, round(m*10000)


def export(j, candidate):
    table = defaultdict(Counter)
    for r, dot in events(j, candidate):
        k, p, m = key(r, dot)
        table[k][p] += m
    return table


def factors(j, s, k):
    schema = gear[j]["jobSchema"]
    aa, speed, alt, C, H, a, b = k
    primary = schema["mainStat"]
    mod = schema["statModifiers"][primary]
    stat = s[primary]
    assert not (aa and primary in ("INT", "MND"))
    assert bool(s["PDMG"]) != bool(s["MDMG"])
    power = s["PDMG"] or s["MDMG"]
    weapon = power + mod*44//100
    if aa:
        weapon = weapon*s["DLY"]//3000
    if "Pet Action Weapon Damage" in alt:
        weapon = power + 44
        if j == "MCH":
            stat += 441 - 440*mod//100
        elif j == "DRK":
            stat += 440 - 440*mod//100
        else:
            raise AssertionError(j)
    AP = 100 + (190 if schema["role"] == "tank" and not alt else 237)*(stat-440)//440
    DET = 1000 + 7*(s["DET"]-440)//139 + H*(7*(s["DHT"]-420)//139)
    TEN = 1000 + 28*(s.get("TEN", 420)-420)//695
    SPD = 1000 + 13*(s.get(speed, 420)-420)//278
    if primary in ("INT", "MND"):
        f = (Q(weapon, 100), Q(AP*DET//1000, 100), Q(TEN, 1000))
    else:
        f = (Q(AP, 100), Q(DET, 1000), Q(TEN, 1000), Q(weapon, 100))
    f += Q(SPD, 1000), 1 if aa else schema["traitDamageMultiplier"]
    assert min(f) >= 1
    t = 10*(s["CRT"]-420)//139
    h = 55*(s["DHT"]-420)//278
    c = (1400+t)*(1000+(400+t)*a//1000) if C else 1000000+(400+t)*max(0, min(t+50+a, 1000))
    d = 5*(1000+b//4) if H else 4000+max(0, min(h+b, 1000))
    return f, c*d


def floorbase(p, f):
    n = p
    for x in f:
        n = math.floor(x*n)
    return max(1, n+int(p < 100))


def score(j, s, table, truncate=False):
    n, ub = 0, [0]*3
    for k, line in table.items():
        f, prob = factors(j, s, k)
        step = math.gcd(*line.values())
        raw = rounded = low = 0
        for p, m in line.items():
            if truncate:
                p = int(p)  # Deliberately wrong control.
            n += m*floorbase(p, f)*prob
            raw += p*m
            rounded += math.floor(p*f[0])*m
            low += int(p < 100)*m
        u = [raw*f[0], rounded, rounded]
        for x in f[1:]:
            u = [x*u[0], x*u[1], math.floor(x*u[2]/step)*step]
        ub = [v+(t+low)*prob for v, t in zip(ub, u)]
    return [Q(x, 4*10**13*jobs[j].get("seconds", 125)) for x in [n, *ub]]


def verify_roster():
    counts, rates, entries, fractional = Counter(), Counter(), Counter(), Counter()
    collected = [[] for _ in range(4)]
    gaps, unsafe, wrong = [], [], {}
    weight_den = 1
    max_error = Q()
    for j, obj in sorted(jobs.items()):
        T = obj.get("seconds", 125)
        first = obj["candidates"][0]
        tab = export(j, first)
        all_weights = [Q(w, 10000) for line in tab.values() for w in line.values()]
        weight_den = math.lcm(weight_den, *(w.denominator for w in all_weights))
        bases = {(p, *k[:3], k[4]) for k, line in tab.items() for p in line}
        outer = {k[3:] for k in tab}
        assert (len(all_weights), len(bases), len(outer), len(tab)) == (
            compressed[j]["weights"], compressed[j]["bases"], compressed[j]["outer"], bound[j]["combined_terms"])
        counts.update(jobs=1, cells=len(all_weights), bases=len(bases), outer=len(outer), bound_groups=len(tab))
        for k, line in tab.items():
            entries[k[3:]] += len(line)
        for r, dot in events(j, first):
            k, p, _ = key(r, dot)
            counts.update(autos=int(k[0]), ticks=int(dot), events=1)
            rates[k[3:]] += 1
            if p % 1:
                assert j == "BLM" and not dot
                fractional[str(p)] += 1
        scores = {}
        for c in obj["candidates"]:
            assert export(j, c) == tab
            name, s = c["attr"], c["stats"]
            assert s == next(z for z in gear[j]["candidates"] if z["attr"] == name)["stats"]
            counts["panels"] += 1
            total = 0
            for r, dot in events(j, c):
                k, p, m = key(r, dot)
                f, prob = factors(j, s, k)
                damage = Q(floorbase(p, f)*prob*m, 4*10**13)
                upstream = r["dot"]["perTick"] if dot else r["direct"]
                max_error = max(max_error, abs(damage-upstream))
                counts["evaluated_hits"] += 1
                total += damage
            exact, u0, u1, u2 = values = score(j, s, tab)
            assert u0 >= u1 >= u2 >= exact
            assert exact == total/T == Q(oracle[j]["scores"][name]) == Q(bound[j]["scores"][name])
            assert total == Q(compressed[j]["totals"][name])
            assert values[1:] == [Q(lev[name]) for lev in bound[j]["upper"]]
            scores[name] = values
            for arr, value in zip(collected, values):
                arr.append(value*T)
            if total.numerator > 2**53-1:
                unsafe.append(j+"."+name)
            if j == "BLM":
                wrong[name] = score(j, s, tab, truncate=True)
        if j == "BLM":
            assert max(wrong["DHT"]) < scores["CRT"][0] < scores["DHT"][0]
            blm = dict(direct=len(first["compiled"]["direct"]), ticks=len(first["compiled"]["ticks"]),
                       fractional_count=sum(fractional.values()), fractional_p=sorted(fractional.items()),
                       true_dps={n: str(v[0]) for n,v in scores.items()},
                       wrong_dht_dps_and_bounds=list(map(str, wrong["DHT"])),
                       wrong_dht_minus_true_dps=[float(v-scores["DHT"][0]) for v in wrong["DHT"]])
        for (a, x), (b, y) in combinations(scores.items(), 2):
            gaps.append((abs(x[0]-y[0]), j, a, b))
            assert all((x[0]-y[0])*(u-v) > 0 for u,v in zip(x[1:], y[1:]))
        for i in range(3):
            order = sorted(scores, key=lambda n: (-scores[n][i+1], n))
            best, inspected = -1, []
            for n in order:
                if scores[n][i+1] < best:
                    break
                inspected.append(n)
                best = max(best, scores[n][0])
            assert inspected == bound[j]["searches"][i]["inspected"]
            assert sorted(n for n in inspected if scores[n][0] == best) == sorted(oracle[j]["winners"])
            counts["inspected_U"+str(i)] += len(inspected)
    assert max_error <= Q(6, 10**11)
    scale = 4*10**9*weight_den
    exacts = collected[0]
    denominators = [math.lcm(*(x.denominator for x in arr)) for arr in collected]
    assert scale == denominators[0] == 8*10**12
    return dict(counts=counts, max_abs_upstream_error=str(max_error), pairs=len(gaps),
                min_gap=list(map(str, min(gaps))), unsafe_reduced_numerators=unsafe,
                outer_signatures=[[*k, rates[k], entries[k]] for k in sorted(rates)],
                weight_lcm=weight_den, total_damage_lcms=list(map(str, denominators)),
                noninteger_at_scale=[sum(x*scale % 1 != 0 for x in arr) for arr in collected],
                overflow_signed64=sum(x*scale >= 2**63 for x in exacts),
                overflow_unsigned64=sum(x*scale >= 2**64 for x in exacts),
                max_scaled_total=str(max(exacts)*scale), blm=blm)


def inversions(points):
    # Stable merge on true scores. Sort points by (upper, exact) to skip equal upper bounds.
    def count(arr):
        if len(arr) <= 1:
            return 0, arr
        mid = len(arr)//2
        x, left = count(arr[:mid])
        y, right = count(arr[mid:])
        i, z, merged = 0, 0, []
        for v in right:
            while i < len(left) and left[i] <= v:
                merged.append(left[i])
                i += 1
            z += len(left)-i
            merged.append(v)
        return x+y+z, merged+left[i:]
    return count([s for _, s in sorted(points)])[0]


def verify_war(data, label):
    axis = json.loads(war.read("axis/axis.json"))
    stored = expected(label)
    rows = [tuple(map(int, line.split())) for line in data.splitlines()]
    assert len(rows) == stored["rows"] and all(len(r) == 19 for r in rows)
    grouped = defaultdict(Counter)
    for r in axis["rows"]:
        if r["selected"]:
            assert r["directBonusPermille"] == r["critBonusPermille"] and r["forceCrit"] == r["forceDhit"]
            grouped[r["auto"], r["forceCrit"], r["critBonusPermille"]][r["potency"]] += r["milliDamageMultiplier"]
    assert len(grouped) == 6 and sum(map(len, grouped.values())) == 21

    def evaluate(stats):
        s, weapon, tn, d, c, h, v = stats
        A = 100+(s-440)*19//44
        D = 1000+(d-440)*7//139
        C = (c-420)*10//139
        H = (h-420)*55//278
        X = (h-420)*7//139
        U = 1000+(v-420)*13//278
        T = 1000+(tn-420)*28//695
        W = weapon+46
        exact = u0 = u1 = u2 = 0
        for (aa, F, b), line in grouped.items():
            f = [(A, 100), (D+X*F, 1000), (T, 1000), (W*28//25 if aa else W, 100), (U if aa else 1000, 1000)]
            assert 0 <= H+b <= 1000 and 0 <= 50+C+b <= 1000 and all(x >= y for x,y in f)
            crit = (1400+C)*(1000+(400+C)*b//1000) if F else 1000000+(400+C)*(50+C+b)
            dh = 5*(1000+b//4) if F else 4000+H+b
            z = 0
            for p, m in line.items():
                base = p
                for x, y in f:
                    base = base*x//y
                z += (base+int(p < 100))*m
            low = sum(m for p,m in line.items() if p < 100)
            raw = sum(p*m for p,m in line.items())
            rounded = sum((p*A//100)*m for p,m in line.items())
            step = math.gcd(*line.values())
            lattice = rounded
            for x,y in f[1:]:
                lattice = lattice*x//(y*step)*step
            tail = math.prod(x for x,y in f[1:])
            exact += z*crit*dh
            u0 += (raw*A*tail + low*10**13)*crit*dh
            u1 += (rounded*tail + low*10**11)*crit*dh
            u2 += (lattice+low)*crit*dh
        assert u0 >= u1*100 >= u2*10**13 >= exact*10**13
        return exact, u0, u1, u2

    denom = 5*10**14
    points = [evaluate(row[-7:]) for row in rows]
    groups = defaultdict(list)
    for i, point in enumerate(points):
        groups[point[0]].append(i)
    numbers = sorted(groups, reverse=True)
    gaps = [(x-y, groups[x][0], groups[y][0]) for x,y in zip(numbers, numbers[1:])]
    diff, i, j = min(gaps)
    ties = sum(math.comb(len(ix), 2) for ix in groups.values())
    panels = Counter(r[-7:] for r in rows)
    same = sum(math.comb(n, 2) for n in panels.values())
    witness = next(groups[k] for k in numbers if len({rows[i][-7:] for i in groups[k]}) > 1)
    reversed_pairs, first = [], []
    for lev, scale in enumerate((10**13, 10**11, 1), 1):
        target = stored["results"][lev-1]
        inv = inversions([(p[lev], p[0]) for p in points])
        order = sorted(range(len(rows)), key=lambda i: -points[i][lev])
        best, checked_ids = -1, []
        for index in order:
            if points[index][lev] < scale*best:
                break
            checked_ids.append(index)
            best = max(best, points[index][0])
        assert inv == target["strict_pair_reversals"] and order[0] == target["upper_winner"]
        assert checked_ids == target["checked"] and groups[best] == target["winners"]
        assert best == numbers[0] and Q(best, denom) == Q(target["best"])
        first.append(order[0])
        reversed_pairs.append(inv)
    return dict(rows=len(rows), unique_panels=len(panels), distinct_scores=len(numbers),
                food_ids=len({r[0] for r in rows}), strength=sorted({r[-7] for r in rows}),
                weapon_damage=sorted({r[-6] for r in rows}), winners=groups[numbers[0]],
                champion_dps=str(Q(numbers[0], denom)), champion_scaled_total=str(numbers[0]),
                runner_up=groups[numbers[1]], lead=str(Q(numbers[0]-numbers[1], denom)),
                tied_row_pairs=ties, same_panel_pairs=same, different_panel_ties=ties-same,
                tie_example=dict(rows=witness, panels=[rows[i][-7:] for i in witness],
                                 dps=str(Q(points[witness[0]][0], denom))),
                min_nonzero_gap=dict(rows=[i,j], dps=str(Q(diff, denom))),
                first_by_upper=first, inversions=reversed_pairs)


result = dict(roster=verify_roster(), war459=verify_war(war.read("search/certrows-7500.txt"), "bound459"))
if opt.complete:
    data = opt.complete.read_bytes().replace(b"\r\n", b"\n")
    assert sha256(data).hexdigest() == "1131eaa89a9f3013ae7e2e02cec832c54933d19ef17e6b3f8031d337d9e00cf6"
    result["war18918"] = verify_war(data, "bound-full")
print(json.dumps(result, indent=2))
