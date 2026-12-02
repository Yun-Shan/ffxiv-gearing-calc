from contextlib import redirect_stdout
from dataclasses import replace
from pathlib import Path
import json
import sys


def sample(config):
    sys.path.insert(0, config["source"])
    from ama_xiv_combat_sim.simulator.damage_simulator import DamageSimulator
    from ama_xiv_combat_sim.simulator.rotation_import_utils.csv_utils import CSVUtils
    from ama_xiv_combat_sim.simulator.skills import create_skill_library, SkillModifier
    from ama_xiv_combat_sim.simulator.stats import Stats
    from ama_xiv_combat_sim.simulator.timeline_builders.damage_builder import DamageBuilder
    from ama_xiv_combat_sim.simulator.timeline_builders.rotation_builder import RotationBuilder

    version = "7.5"
    level = config["level"]
    library = create_skill_library(version=version, level=level)
    reports = []
    for profile in config["profiles"]:
        job = profile["jobId"]
        stats = Stats(
            job_class=job, version=version, level=level, wd=profile["wd"],
            main_stat=profile["main"], speed_stat=profile["speed"],
            crit_stat=profile["crit"], dh_stat=profile["dhit"], det_stat=profile["det"],
            tenacity=420, weapon_delay=profile["delay"], num_roles_in_party=0,
        )
        rotation = RotationBuilder(
            stats, library, enable_autos=job == "BRD", ignore_trailing_dots=True,
            default_target="Boss0", use_strict_skill_naming=False,
        )
        source = Path(config["work"]) / f"{job}-rotation.csv"
        for action in CSVUtils.read_rotation_from_csv(source, skiprows=2):
            # Keep the author's own-job timeline and exclude potions and other jobs' buffs.
            if action.job_class not in (None, job) or action.skill_name == "Grade 4 Gemdraught":
                continue
            modifier = (
                SkillModifier(with_condition=action.skill_conditional)
                if action.skill_conditional else None
            )
            rotation.add(action.t, action.skill_name, skill_modifier=modifier, targets=action.targets)
        instances = DamageBuilder(stats, library).get_damage_instances(rotation.get_skill_timing())
        rows = []
        for crit, dhit, det in config["perturbations"]:
            case = replace(
                stats, crit_stat=stats.crit_stat + crit,
                dh_stat=stats.dh_stat + dhit, det_stat=stats.det_stat + det,
            )
            damage = DamageSimulator(case, instances, num_samples=1).get_expected_damage()
            rows.append(float(damage))
        reports.append(rows)
    return reports


if __name__ == "__main__":
    config = json.load(sys.stdin)
    with redirect_stdout(sys.stderr):
        reports = sample(config)
    print(json.dumps(reports, allow_nan=False))
