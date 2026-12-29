#!/usr/bin/env python3
"""Offline design checks using Python's standard library; not D1/runtime certification."""
from __future__ import annotations

import json
import re
import sqlite3
import os
from pathlib import Path
from urllib.parse import unquote, urlsplit

ROOT = Path(__file__).resolve().parents[1]
CONTRACTS = ROOT / "docs/design/contracts"
CHECKS = 0


def check(condition: bool, message: str) -> None:
    global CHECKS
    if not condition:
        raise AssertionError(message)
    CHECKS += 1


def load_json(path: Path):
    def unique_pairs(pairs):
        result = {}
        for key, value in pairs:
            if key in result:
                raise ValueError(f"Duplicate JSON key {key!r} in {path}")
            result[key] = value
        return result
    return json.loads(path.read_text(), object_pairs_hook=unique_pairs)


def check_json_references(document, path: Path) -> None:
    def walk(value):
        if isinstance(value, dict):
            if "$ref" in value:
                target = value["$ref"]
                parts = urlsplit(target)
                check(not parts.scheme and not parts.netloc, f"Nonlocal JSON ref: {target}")
                destination = (path.parent / unquote(parts.path)).resolve() if parts.path else path
                check(destination.is_relative_to(ROOT), f"JSON ref escapes repo: {target}")
                current = document if destination == path else load_json(destination)
                if parts.fragment:
                    check(parts.fragment.startswith("/"), f"Unsupported JSON pointer {target}")
                    for token in unquote(parts.fragment)[1:].split("/"):
                        token = token.replace("~1", "/").replace("~0", "~")
                        current = current[int(token)] if isinstance(current, list) else current[token]
                check(current is not None, f"Unresolved JSON ref: {target}")
            for item in value.values():
                walk(item)
        elif isinstance(value, list):
            for item in value:
                walk(item)
    walk(document)


def heading_anchors(text: str) -> set[str]:
    anchors, counts = set(), {}
    for line in text.splitlines():
        match = re.match(r"^#{1,6}\s+(.+?)\s*#*\s*$", line)
        if match:
            value = re.sub(r"<[^>]*>", "", match[1]).lower()
            value = re.sub(r"[^\w\-\s]", "", value).replace(" ", "-")
            count = counts.get(value, 0)
            counts[value] = count + 1
            anchors.add(f"{value}-{count}" if count else value)
    return anchors


def check_documents() -> None:
    excluded = {'.git', 'node_modules', '.cloudflare', '.wrangler', 'dist', 'coverage', 'private', 'test-results', '__pycache__'}
    paths = []
    for directory, folders, files in os.walk(ROOT):
        folders[:] = [name for name in folders if name not in excluded]
        paths.extend(Path(directory) / name for name in files)
    for path in paths:
        if not path.is_file() or ".git" in path.parts:
            continue
        if path.suffix not in {".md", ".json", ".sql", ".py", ".yml", ".yaml"}:
            continue
        text = path.read_text()
        check("\u2013" not in text, f"En dash in {path.relative_to(ROOT)}")
        if path.suffix == ".json":
            document = load_json(path)
            check_json_references(document, path)
        if path.suffix != ".md":
            continue
        # Remove fenced examples before checking actual Markdown links.
        body = re.sub(r"```.*?```", "", text, flags=re.S)
        for target in re.findall(r"!?\[[^\]\n]*\]\(([^)\n]+)\)", body):
            target = target.strip().strip("<>")
            parts = urlsplit(target)
            if parts.scheme or parts.netloc:
                continue  # Deliberately no network access in CI.
            destination = (path.parent / unquote(parts.path)).resolve() if parts.path else path
            check(destination.is_relative_to(ROOT), f"Markdown link escapes repo: {target}")
            check(destination.exists(), f"Broken link in {path.relative_to(ROOT)}: {target}")
            if parts.fragment and destination.suffix == ".md":
                check(unquote(parts.fragment) in heading_anchors(destination.read_text()),
                      f"Missing heading in {destination.relative_to(ROOT)}: {parts.fragment}")


def check_api() -> None:
    spec = load_json(CONTRACTS / "openapi.json")
    check(spec["openapi"] == "3.1.0", "OpenAPI version")
    check(bool(spec["security"]), "API requires authentication")
    expected = {
        "/api/v1/businesses", "/api/v1/businesses/{businessId}/keywords",
        "/api/v1/businesses/{businessId}/scans", "/api/v1/scans/{scanId}/grid",
        "/api/v1/businesses/{businessId}/trends", "/api/v1/comparisons",
        "/api/v1/scans/{scanId}/export.csv", "/api/v1/status",
    }
    check(set(spec["paths"]) == expected, "Expected read-only endpoints")
    ids = set()
    for path, item in spec["paths"].items():
        check(set(item) == {"get"}, f"Unexpected write operation: {path}")
        operation = item["get"]
        check(operation["operationId"] not in ids, "Unique operation IDs")
        ids.add(operation["operationId"])
        check(operation.get("security", spec["security"]) != [], "Authentication cannot be disabled")
        check(set(operation["responses"]) == {"200", "401", "403", "404", "409", "422", "503"},
              f"Error responses missing for {path}")
        parameters = operation["parameters"]
        for name in re.findall(r"{([^}]+)}", path):
            check(any(p["name"] == name and p["in"] == "path" and p["required"] for p in parameters),
                  f"Missing path parameter {name}")
        for response in operation["responses"].values():
            if "$ref" not in response:
                check(all("schema" in media for media in response["content"].values()),
                      f"Response schema missing for {path}")
    scans = spec["paths"]["/api/v1/businesses/{businessId}/scans"]["get"]
    limit = next(p["schema"] for p in scans["parameters"] if p["name"] == "limit")
    check(limit["default"] == 20 and limit["maximum"] == 50, "Bounded scan pagination")
    check(spec["components"]["schemas"]["JobState"]["enum"] ==
          ["pending", "claimed", "request_started", "succeeded", "failed", "unknown", "cancelled"],
          "Job states match the SQL contract")


def check_pilot() -> dict:
    p = load_json(CONTRACTS / "pilot.example.json")
    check(p["enabled"] is False, "Pilot must be disabled by default")
    cid = p["business"]["referenceCid"]
    check(isinstance(cid, str) and cid.isdigit(), "CID must remain a decimal string")
    check(int(cid) > 2**53 - 1, "Pilot exercises CID precision beyond JS safe integers")
    check(p["grid"]["size"] in (3, 5, 7, 9), "Supported odd grid size")
    points = p["grid"]["size"] ** 2 - len(p["grid"]["excludedPointIndexes"])
    check(points * len(p["keywords"]) <= p["limits"]["maxJobsPerScan"] == 245,
          "Pilot job count fits the reviewed ceiling")
    check(p["search"]["scoredDepth"] == 20, "Scoring is top20")
    check(p["limits"]["automaticPaidAttemptsPerJob"] == 1, "One paid attempt per job")
    check(p["retention"]["rawProviderResponses"] is False, "No raw provider retention")
    check(p["schedule"]["timeZone"] == "Pacific/Auckland", "DST-aware pilot zone")
    check(p["limits"]["developmentPhaseBudgetMicrousd"] == 1000000, "Development cap is one dollar total")
    return p


def check_sql(pilot: dict) -> None:
    db = sqlite3.connect(":memory:")
    db.executescript((CONTRACTS / "schema.sql").read_text())
    check(db.execute("PRAGMA foreign_keys").fetchone()[0] == 1, "Foreign keys enabled")
    check(db.execute("SELECT scans_paused FROM operational_control").fetchone()[0] == 1,
          "Operational pause enabled by default")

    def reject(sql, args=(), message="SQL invariant"):
        try:
            db.execute(sql, args)
        except sqlite3.IntegrityError:
            check(True, message)
        else:
            raise AssertionError(f"Expected rejection: {message}")

    db.executemany("INSERT INTO businesses(id,name) VALUES (?,?)", [("b1", "Fixture A"), ("b2", "Fixture B")])
    for config, business, revision in [("c1", "b1", 1), ("c2", "b1", 2), ("c3", "b2", 1)]:
        db.execute("INSERT INTO configs VALUES (?,?,?,?,?,?)",
                   (config, business, revision, json.dumps(pilot), "fixture-commit", 1))
        db.execute("INSERT INTO keywords VALUES (?,?,?,?)", ("k" + config[1:], config, "fixture", "series"))
        for index in range(3):
            db.execute("INSERT INTO grid_points VALUES (?,?,?,?,?,?)", (config, index, 0, index, 0.0, 0.0))
    kind, value = db.execute("SELECT json_type(config_json,'$.business.referenceCid'), "
                            "json_extract(config_json,'$.business.referenceCid') FROM configs WHERE id='c1'").fetchone()
    check(kind == "text" and value == pilot["business"]["referenceCid"], "CID preserved through SQL JSON")
    reject("UPDATE configs SET config_json='{}' WHERE id='c1'", message="Configuration revisions are immutable")
    reject("UPDATE keywords SET series_key='changed' WHERE id='k1'", message="Comparison series is immutable")
    reject("UPDATE grid_points SET latitude=1 WHERE config_id='c1'", message="Historical coordinates are immutable")
    db.executemany("INSERT INTO monthly_budgets VALUES (?,?,?)", [("2027-01", 5000, "test"), ("2027-02", 5000, "test")])
    scan_sql = ("INSERT INTO scans(id,business_id,config_id,schedule_slot,scheduled_at,budget_month,"
                "expected_jobs,unit_reservation_microusd,reserved_microusd,state,created_at,deadline_at)"
                " VALUES (?,?,?,?,1,?,?,1000,?,'planned',1,100)")
    db.execute(scan_sql, ("s1", "b1", "c1", "2027-01-06", "2027-01", 3, 3000))
    reject(scan_sql, ("duplicate", "b1", "c2", "2027-01-06", "2027-02", 1, 1000),
           "Same business/local slot is unique even after configuration changes")
    db.execute(scan_sql, ("s2", "b1", "c1", "2027-01-13", "2027-01", 2, 2000))
    reject(scan_sql, ("overbudget", "b1", "c1", "2027-01-20", "2027-01", 1, 1000), "Atomic monthly budget cap")
    reject(scan_sql, ("wrongconfig", "b1", "c3", "2027-02-03", "2027-02", 1, 1000), "Business/config FK")
    reject("UPDATE scans SET reserved_microusd=0 WHERE id='s1'", message="Reservation cannot be released by update")
    job_sql = "INSERT INTO jobs(id,scan_id,config_id,keyword_id,point_index) VALUES (?,?,?,?,?)"
    db.execute(job_sql, ("j1", "s1", "c1", "k1", 0))
    reject(job_sql, ("dupjob", "s1", "c1", "k1", 0), "Unique keyword/grid job")
    reject(job_sql, ("wrongkeyword", "s1", "c1", "k2", 1), "Keyword/config FK")
    reject(job_sql, ("wrongscan", "s1", "c2", "k2", 1), "Scan/config FK")
    reject(job_sql, ("wrongpoint", "s1", "c1", "k1", 80), "Grid point FK")
    claim = "UPDATE jobs SET state='claimed',claim_token=?,lease_until=20 WHERE id='j1' AND state='pending' AND paid_attempts=0"
    check(db.execute(claim, ("owner-a",)).rowcount == 1, "First atomic claim succeeds")
    check(db.execute(claim, ("owner-b",)).rowcount == 0, "Duplicate atomic claim loses")
    start = ("UPDATE jobs SET state='request_started',paid_attempts=1,started_at=10 "
             "WHERE id='j1' AND state='claimed' AND claim_token=? AND paid_attempts=0")
    check(db.execute(start, ("owner-a",)).rowcount == 1, "One paid attempt starts")
    check(db.execute(start, ("owner-a",)).rowcount == 0, "Replay does not start another attempt")
    db.execute("UPDATE jobs SET state='unknown' WHERE id='j1'")
    reject("UPDATE jobs SET state='pending' WHERE id='j1'", message="Unknown job cannot re-enter pending")
    reject("UPDATE jobs SET paid_attempts=0 WHERE id='j1'", message="Paid attempt cannot reset")
    reject("UPDATE jobs SET paid_attempts=2 WHERE id='j1'", message="Second paid attempt forbidden")
    db.execute(job_sql, ("j2", "s1", "c1", "k1", 1))
    db.execute("UPDATE jobs SET state='succeeded',paid_attempts=1,outcome='not_found',observed_at=10 WHERE id='j2'")
    db.execute(job_sql, ("j3", "s1", "c1", "k1", 2))
    db.execute("UPDATE jobs SET state='failed' WHERE id='j3'")
    reject("UPDATE jobs SET rank=21 WHERE id='j3'", message="Failures cannot become rank21")
    reject("UPDATE jobs SET outcome='not_found' WHERE id='j3'", message="Failure is not a measurement")
    reject("UPDATE jobs SET state='succeeded',paid_attempts=1,observed_at=10 WHERE id='j3'", message="Success cannot have NULL outcome")
    scores = dict(db.execute("SELECT id, CASE WHEN state='succeeded' AND outcome='ranked' THEN rank "
                             "WHEN state='succeeded' AND outcome='not_found' THEN 21 ELSE NULL END FROM jobs"))
    check(scores == {"j1": None, "j2": 21, "j3": None}, "Unknown/error excluded; genuine absence scores21")
    summary = "INSERT INTO scan_summaries VALUES (?,?,3,1,21,0,0,20)"
    reject(summary, ("s1", "k2"), "Summary cannot join a different config keyword")
    db.execute(summary, ("s1", "k1"))
    reject("UPDATE scan_summaries SET keyword_id='k2' WHERE scan_id='s1'", message="Summary FK equivalent applies on update")
    check(not db.execute("PRAGMA foreign_key_check").fetchall(), "Fixture FK consistency")
    check(db.execute("PRAGMA integrity_check").fetchone()[0] == "ok", "SQLite integrity")
    db.executemany("INSERT INTO monthly_budgets VALUES (?,?,?)", [("2027-03", 2000000, "test"), ("2027-04", 2000000, "test")])
    # Existing development reservations total 5000; fill the remaining 995000.
    db.execute("INSERT INTO scans(id,business_id,config_id,schedule_slot,scheduled_at,budget_month,expected_jobs,unit_reservation_microusd,reserved_microusd,state,created_at,deadline_at) VALUES ('dev-full','b1','c1','2027-03-03',1,'2027-03',199,5000,995000,'planned',1,100)")
    reject(scan_sql, ("dev-next-month", "b1", "c1", "2027-04-07", "2027-04", 1, 1000), "Development allowance does not reset next month")
    reject("UPDATE scans SET spend_phase='production' WHERE id='dev-full'", message="Cannot relabel development spend to restore allowance")
    reject("INSERT INTO scans(id,business_id,config_id,schedule_slot,scheduled_at,budget_month,spend_phase,expected_jobs,unit_reservation_microusd,reserved_microusd,state,created_at,deadline_at) VALUES ('prod-early','b1','c1','2027-04-14',1,'2027-04','production',1,1000,1000,'planned',1,100)", message="Production admission disabled before release")
    db.close()


def main() -> None:
    check_documents()
    check_api()
    check_sql(check_pilot())
    print(f"PASS: {CHECKS} offline design checks (links, JSON references, API bounds, pilot, SQL invariants)")
    print("Scope: SQLite contract validation only; Cloudflare D1, Access, CPU limits and live provider behavior remain implementation gates.")


if __name__ == "__main__":
    main()
