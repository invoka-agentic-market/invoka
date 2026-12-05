"""Dose-response analysis: reading messy files, and the fit itself."""

from __future__ import annotations

import math
from pathlib import Path

import numpy as np
import pytest
from scipy import stats

from app.doseresponse import (
    analyze_dose_response_files,
    fit_dose_response,
    parse_number,
    read_dose_response,
)

TIDY = "dose,response,total\n0,0,20\n0.1,1,20\n0.25,3,20\n0.5,7,20\n1,14,20\n2.5,18,20\n5,20,20\n"


def write(tmp_path: Path, name: str, text: str) -> Path:
    path = tmp_path / name
    path.write_text(text, encoding="utf-8")
    return path


# ----------------------------------------------------------------- reading


def test_reads_a_tidy_csv(tmp_path: Path) -> None:
    table = read_dose_response(write(tmp_path, "tidy.csv", TIDY))
    assert table.doses == [0, 0.1, 0.25, 0.5, 1, 2.5, 5]
    assert table.affected == [0, 1, 3, 7, 14, 18, 20]
    assert table.total == [20] * 7
    assert table.mapping["dose"] == "dose"


def test_reads_portuguese_headers_units_and_decimal_commas(tmp_path: Path) -> None:
    text = (
        "Ensaio de toxicidade - lote 42\n"
        "\n"
        "Dose (mg/kg);Mortos;Total\n"
        "0;0;10\n"
        "0,5;2;10\n"
        "1,5;5;10\n"
        "4,5;9;10\n"
    )
    table = read_dose_response(write(tmp_path, "ensaio.csv", text))
    assert table.doses == [0, 0.5, 1.5, 4.5]
    assert table.affected == [0, 2, 5, 9]
    assert table.unit == "mg/kg"
    assert table.mapping["affected"] == "Mortos"


def test_reads_a_percentage_column(tmp_path: Path) -> None:
    text = "Concentration (ug/mL)\tMortality %\tN\n1\t10\t20\n4\t50\t20\n16\t90\t20\n"
    table = read_dose_response(write(tmp_path, "pct.tsv", text))
    assert table.affected == [2, 10, 18]
    assert table.unit == "µg/mL"
    assert any("percentage" in note for note in table.notes)


def test_group_size_written_once_in_the_header(tmp_path: Path) -> None:
    text = "Trial 7 (n = 25)\ndose,dead\n1,5\n10,20\n100,24\n"
    table = read_dose_response(write(tmp_path, "fixed.csv", text))
    assert table.total == [25, 25, 25]
    assert table.mapping["total"] == "fixed: 25"


def test_unusable_rows_are_skipped_not_fatal(tmp_path: Path) -> None:
    text = "dose,dead,total\n1,2,20\n,,\nnot a dose,3,20\n10,15,20\n100,19,20\n"
    table = read_dose_response(write(tmp_path, "messy.csv", text))
    assert table.doses == [1, 10, 100]
    assert table.skipped_rows == 1


def test_reads_an_excel_file(tmp_path: Path) -> None:
    openpyxl = pytest.importorskip("openpyxl")
    book = openpyxl.Workbook()
    sheet = book.active
    sheet.append(["Study 12", None])
    sheet.append(["Dose (mg/L)", "Dead", "Exposed"])
    for row in ([0, 0, 20], [2, 4, 20], [8, 11, 20], [32, 19, 20]):
        sheet.append(row)
    path = tmp_path / "study.xlsx"
    book.save(path)
    table = read_dose_response(path)
    assert table.doses == [0, 2, 8, 32]
    assert table.unit == "mg/L"


def test_a_file_without_a_dose_column_explains_itself(tmp_path: Path) -> None:
    with pytest.raises(ValueError, match="dose"):
        read_dose_response(write(tmp_path, "bad.csv", "name,value\na,1\nb,2\n"))


def test_a_file_without_a_group_size_explains_itself(tmp_path: Path) -> None:
    with pytest.raises(ValueError, match="group-size"):
        read_dose_response(write(tmp_path, "nototal.csv", "dose,dead\n1,2\n10,8\n"))


def test_more_affected_than_the_group_is_rejected(tmp_path: Path) -> None:
    with pytest.raises(ValueError, match="impossible"):
        read_dose_response(write(tmp_path, "wrong.csv", "dose,dead,total\n1,30,20\n10,15,20\n"))


@pytest.mark.parametrize(
    ("text", "expected"),
    [("1,5", 1.5), ("1.234,5", 1234.5), ("1,234.5", 1234.5), ("1,000", 1000.0),
     ("12%", 12.0), ("> 100", 100.0), ("", None), ("abc", None)],
)
def test_number_parsing(text: str, expected: float | None) -> None:
    assert parse_number(text) == expected


# ----------------------------------------------------------------- the fit


def _simulate(ld50: float, slope: float, doses: list[float], n: int, seed: int) -> list[tuple[float, float, float]]:
    """Counts drawn from a known probit curve, to check the estimate recovers it."""
    rng = np.random.default_rng(seed)
    rows = []
    for dose in doses:
        p = float(stats.norm.cdf(slope * (math.log10(dose) - math.log10(ld50))))
        rows.append((dose, float(rng.binomial(n, p)), float(n)))
    return rows


def test_recovers_a_known_ld50(tmp_path: Path) -> None:
    """Data from a curve with a 50% point at 10: the estimate must land on it."""
    rows = _simulate(10.0, 2.0, [0.5, 1, 2, 5, 10, 20, 50, 100, 200], 60, seed=7)
    text = "dose,dead,total\n" + "".join(f"{d},{a:.0f},{t:.0f}\n" for d, a, t in rows)
    result = fit_dose_response(read_dose_response(write(tmp_path, "sim.csv", text)))
    estimate = result["estimate"]
    assert estimate["dose"] == pytest.approx(10.0, rel=0.15)
    assert estimate["lower"] < 10.0 < estimate["upper"]
    assert result["models"]["probit"]["slope"] == pytest.approx(2.0, rel=0.25)


def test_matches_the_textbook_fit_on_the_sample_data(tmp_path: Path) -> None:
    result = fit_dose_response(read_dose_response(write(tmp_path, "tidy.csv", TIDY)))
    estimate = result["estimate"]
    # The 50% point sits between the 0.5 (35%) and 1.0 (70%) doses.
    assert 0.5 < estimate["dose"] < 1.0
    assert estimate["lower"] < estimate["dose"] < estimate["upper"]
    assert result["best_model"] in {"probit", "logit"}
    assert result["models"]["logit"]["df"] == 4  # six treated doses, two parameters


def test_effect_levels_are_ordered(tmp_path: Path) -> None:
    result = fit_dose_response(read_dose_response(write(tmp_path, "tidy.csv", TIDY)))
    doses = [ed["dose"] for ed in result["models"][result["best_model"]]["effective_doses"]]
    assert doses == sorted(doses)


def test_control_response_triggers_abbott(tmp_path: Path) -> None:
    text = "dose,dead,total\n0,2,20\n1,6,20\n10,13,20\n100,19,20\n"
    result = fit_dose_response(read_dose_response(write(tmp_path, "ctrl.csv", text)))
    assert result["control"]["abbott_applied"] is True
    assert any("Abbott" in w for w in result["warnings"])
    # The control group itself is never part of the regression.
    assert result["models"]["probit"]["df"] == 1


def test_a_control_at_half_is_refused(tmp_path: Path) -> None:
    text = "dose,dead,total\n0,11,20\n1,13,20\n10,16,20\n"
    with pytest.raises(ValueError, match="control"):
        fit_dose_response(read_dose_response(write(tmp_path, "bad-ctrl.csv", text)))


def test_warns_when_no_dose_reaches_half(tmp_path: Path) -> None:
    text = "dose,dead,total\n1,1,40\n2,2,40\n4,5,40\n"
    result = fit_dose_response(read_dose_response(write(tmp_path, "low.csv", text)))
    assert any("extrapolated" in w for w in result["warnings"])


def test_flat_response_gives_no_estimate(tmp_path: Path) -> None:
    text = "dose,dead,total\n1,10,20\n10,10,20\n100,10,20\n"
    result = fit_dose_response(read_dose_response(write(tmp_path, "flat.csv", text)))
    assert result["estimate"]["dose"] is None or result["estimate"]["lower"] is None


def test_scattered_groups_widen_the_interval(tmp_path: Path) -> None:
    """Overdispersed counts must not produce a falsely narrow interval."""
    clean = "dose,dead,total\n1,10,100\n2,30,100\n4,50,100\n8,70,100\n16,90,100\n"
    noisy = "dose,dead,total\n1,18,100\n2,22,100\n4,62,100\n8,58,100\n16,92,100\n"
    a = fit_dose_response(read_dose_response(write(tmp_path, "a.csv", clean)))
    b = fit_dose_response(read_dose_response(write(tmp_path, "b.csv", noisy)))
    assert b["models"]["probit"]["heterogeneity_applied"] is True
    assert a["models"]["probit"]["heterogeneity_applied"] is False
    width = lambda r: math.log10(r["estimate"]["upper"]) - math.log10(r["estimate"]["lower"])
    assert width(b) > width(a)


def test_matches_base_r_glm(tmp_path: Path) -> None:
    """Golden values from base R: glm(cbind(dead, total-dead) ~ log10(dose), binomial).

    The top dose here is 20/20, which drives dp/deta to zero. A solver that divides by it
    diverges on the logit link while R converges, so this case is the regression guard.
    """
    text = "dose,dead,total\n0.1,1,20\n0.25,3,20\n0.5,7,20\n1,14,20\n2.5,18,20\n5,20,20\n"
    result = fit_dose_response(read_dose_response(write(tmp_path, "r.csv", text)))
    expected = {
        "probit": {"intercept": 0.4525802905, "slope": 2.3738420925,
                   "ld50": 0.6446840517, "deviance": 1.3756976481, "slope_se": 0.3568530300},
        "logit": {"intercept": 0.7881039098, "slope": 4.1956166154,
                  "ld50": 0.6488736980, "deviance": 1.3596640013, "slope_se": None},
    }
    for link, want in expected.items():
        model = result["models"][link]
        assert "error" not in model, f"{link} failed to fit"
        assert model["intercept"] == pytest.approx(want["intercept"], abs=1e-5)
        assert model["slope"] == pytest.approx(want["slope"], abs=1e-5)
        assert model["deviance"] == pytest.approx(want["deviance"], abs=1e-6)
        ld50 = next(ed for ed in model["effective_doses"] if ed["level"] == 0.5)
        assert ld50["dose"] == pytest.approx(want["ld50"], abs=1e-6)
        if want["slope_se"]:
            assert model["slope_se"] == pytest.approx(want["slope_se"], abs=1e-4)
    # Fieller is a little wider than the delta-method interval MASS::dose.p gives (0.485-0.858).
    assert result["estimate"]["lower"] < 0.485
    assert result["estimate"]["upper"] > 0.858


def test_a_fully_affected_top_group_does_not_break_the_fit(tmp_path: Path) -> None:
    text = "dose,dead,total\n1,0,25\n10,12,25\n100,25,25\n1000,25,25\n"
    result = fit_dose_response(read_dose_response(write(tmp_path, "sat.csv", text)))
    for link in ("probit", "logit"):
        model = result["models"][link]
        assert "error" not in model
        assert 0 < model["slope"] < 100, f"{link} slope ran away: {model['slope']}"
    assert 1 < result["estimate"]["dose"] < 100


@pytest.mark.parametrize(
    "text",
    [
        TIDY,
        "dose,dead,total\n1,10,100\n2,30,100\n4,50,100\n8,70,100\n16,90,100\n",
        "dose,dead,total\n1,18,100\n2,22,100\n4,62,100\n8,58,100\n16,92,100\n",
        "dose,dead,total\n0,1,20\n5,4,20\n50,11,20\n500,18,20\n",
    ],
)
def test_the_interval_always_brackets_the_estimate(tmp_path: Path, text: str) -> None:
    """A Fieller interval that excludes its own estimate means the formula is wrong."""
    result = fit_dose_response(read_dose_response(write(tmp_path, "ci.csv", text)))
    for model in result["models"].values():
        for ed in model.get("effective_doses", []):
            if ed.get("lower") and ed.get("upper"):
                assert ed["lower"] < ed["dose"] < ed["upper"], f"{model['link']} ED{ed['level']:.0%}"


def test_an_unbounded_interval_is_reported_not_faked(tmp_path: Path) -> None:
    """Groups that scatter wildly must give no interval rather than a narrow wrong one."""
    text = "dose,dead,total\n1,30,100\n2,12,100\n4,70,100\n8,40,100\n16,95,100\n"
    result = fit_dose_response(read_dose_response(write(tmp_path, "wild.csv", text)))
    estimate = result["estimate"]
    assert estimate["dose"] is not None
    assert estimate["lower"] is None and estimate["upper"] is None
    assert "precise" in estimate["note"]


def test_fit_quality_is_reported(tmp_path: Path) -> None:
    result = fit_dose_response(read_dose_response(write(tmp_path, "tidy.csv", TIDY)))
    model = result["models"]["probit"]
    assert model["chi_square"] >= 0
    assert 0 <= model["goodness_of_fit_p"] <= 1
    assert model["slope_se"] > 0


# ----------------------------------------------------------------- whole run


def test_analyzes_two_files_and_compares_them(tmp_path: Path) -> None:
    weak = "dose,dead,total\n0,0,20\n1,2,20\n10,10,20\n100,18,20\n"
    strong = "dose,dead,total\n0,0,20\n0.1,2,20\n1,10,20\n10,18,20\n"
    paths = [write(tmp_path, "weak.csv", weak), write(tmp_path, "strong.csv", strong)]
    output = analyze_dose_response_files(paths, ["weak.csv", "strong.csv"])
    assert output["status"] == "success"
    samples = output["results"]["samples"]
    assert len(samples) == 2
    # The second product acts at a tenth of the dose.
    assert samples[0]["estimate"]["dose"] > samples[1]["estimate"]["dose"]
    ratio = output["results"]["comparison"]["samples"][1]["ratio_to_reference"]
    assert ratio["ratio"] == pytest.approx(0.1, rel=0.4)
    assert ratio["lower"] < ratio["ratio"] < ratio["upper"]


def test_a_bad_file_reports_an_error_not_a_crash(tmp_path: Path) -> None:
    output = analyze_dose_response_files([write(tmp_path, "junk.csv", "a,b\n1,2\n")], ["junk.csv"])
    assert output["status"] == "error"
    assert "dose" in output["error"]


def test_curve_covers_the_estimate(tmp_path: Path) -> None:
    result = fit_dose_response(read_dose_response(write(tmp_path, "tidy.csv", TIDY)))
    curve = result["curve"]
    assert min(curve["dose"]) < result["estimate"]["dose"] < max(curve["dose"])
    assert curve["proportion"] == sorted(curve["proportion"])


def test_interpretation_warnings_for_unit_and_endpoint(tmp_path):
    from app.doseresponse import analyze_dose_response_files

    plain = tmp_path / "plain.csv"
    plain.write_text("dose,response,total\n0.25,3,20\n0.5,7,20\n1,14,20\n2,19,20\n")
    warnings = analyze_dose_response_files([plain])["results"]["samples"][0]["warnings"]
    assert any("No dose unit" in w for w in warnings)
    assert any("does not say it counts deaths" in w for w in warnings)

    lethal = tmp_path / "lethal.csv"
    lethal.write_text("Dose (mg/kg),Dead,Total\n0.25,3,20\n0.5,7,20\n1,14,20\n2,19,20\n")
    warnings = analyze_dose_response_files([lethal])["results"]["samples"][0]["warnings"]
    assert not any("No dose unit" in w or "counts deaths" in w for w in warnings)
