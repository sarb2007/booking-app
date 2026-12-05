"""
test_api.py: automated tests for the booking API.

They run against a separate Neon "test" branch (TEST_DATABASE_URL in .env),
which is wiped before every test. Never point it at your real database.

Dates: tests must never use fixed dates like "2026-12-07". Once that day passes,
the "no past bookings" rule would make the test fail. So we always ask for
"the next Monday" (or Tuesday, and so on) with next_weekday().
"""
import os
from datetime import date, timedelta

import psycopg
import pytest
from dotenv import load_dotenv
from fastapi.testclient import TestClient

import main

load_dotenv()
TEST_URL = os.environ.get("TEST_DATABASE_URL")
DAY = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"]


@pytest.fixture
def client(monkeypatch):
    # Safety net: refuse to wipe anything unless this is clearly a separate database
    assert TEST_URL, "Set TEST_DATABASE_URL in .env"
    assert TEST_URL != os.environ.get("DATABASE_URL"), "Test DB must not be the real DB"
    conn = psycopg.connect(TEST_URL, autocommit=True)
    conn.execute("DROP SCHEMA public CASCADE")
    conn.execute("CREATE SCHEMA public")
    with open("schema.sql") as f:
        conn.execute(f.read())
    conn.close()
    monkeypatch.setattr(main, "DATABASE_URL", TEST_URL)
    return TestClient(main.app)


# ---------- helpers ----------
def next_weekday(weekday, min_days=2):
    """Date (YYYY-MM-DD) of the next given weekday (0 = Monday), at least min_days from today."""
    d = date.today() + timedelta(days=min_days)
    while d.weekday() != weekday:
        d += timedelta(days=1)
    return d.isoformat()


def make_user(client, name, email, role):
    """Register and log in. Returns the Authorization header to send with requests."""
    client.post("/register", json={
        "name": name, "email": email, "password": "password123", "role": role})
    r = client.post("/login", json={"email": email, "password": "password123"})
    return {"Authorization": f"Bearer {r.json()['access_token']}"}


def open_shop(client, owner, weekday, start="09:00", end="17:00"):
    """Give the owner working hours on one weekday."""
    return client.post("/availability", headers=owner, json={
        "day_of_week": DAY[weekday], "start_time": start, "end_time": end})


def add_service(client, owner, name="Haircut", minutes=30, price=15):
    return client.post("/services", headers=owner, json={
        "name": name, "duration_min": minutes, "price": price}).json()["id"]


def book(client, who, service_id, start_time):
    return client.post("/bookings", headers=who, json={
        "service_id": service_id, "start_time": start_time})


# ---------- accounts ----------
def test_register_and_login(client):
    r = client.post("/register", json={
        "name": "Lee", "email": "lee@mail.com",
        "password": "password123", "role": "customer"})
    assert r.status_code == 201

    r = client.post("/login", json={"email": "lee@mail.com", "password": "password123"})
    assert r.status_code == 200
    assert "access_token" in r.json()
    assert r.json()["name"] == "Lee"


def test_wrong_password_rejected(client):
    client.post("/register", json={
        "name": "Lee", "email": "lee@mail.com",
        "password": "password123", "role": "customer"})
    r = client.post("/login", json={"email": "lee@mail.com", "password": "wrongpass1"})
    assert r.status_code == 401


def test_invalid_email_rejected(client):
    r = client.post("/register", json={
        "name": "Bad", "email": "preet",
        "password": "password123", "role": "customer"})
    assert r.status_code == 422


def test_duplicate_email_rejected(client):
    body = {"name": "Lee", "email": "lee@mail.com", "password": "password123", "role": "customer"}
    assert client.post("/register", json=body).status_code == 201
    assert client.post("/register", json=body).status_code == 409


def test_only_the_first_owner_can_sign_up(client):
    assert client.get("/owner-signup-open").json() == {"open": True}

    first = client.post("/register", json={
        "name": "Amy", "email": "amy@mail.com", "password": "password123", "role": "owner"})
    assert first.status_code == 201
    assert client.get("/owner-signup-open").json() == {"open": False}

    second = client.post("/register", json={
        "name": "Eve", "email": "eve@mail.com", "password": "password123", "role": "owner"})
    assert second.status_code == 403

    # Customers can still sign up
    customer = client.post("/register", json={
        "name": "Sam", "email": "sam@mail.com", "password": "password123", "role": "customer"})
    assert customer.status_code == 201


# ---------- booking rules ----------
def test_overlap_rules(client):
    owner = make_user(client, "Amy", "amy@mail.com", "owner")
    customer = make_user(client, "Sam", "sam@mail.com", "customer")
    wed = next_weekday(2)
    open_shop(client, owner, 2)
    sid = add_service(client, owner)

    assert book(client, customer, sid, f"{wed} 11:00").status_code == 201
    assert book(client, customer, sid, f"{wed} 11:15").status_code == 409   # overlaps
    assert book(client, customer, sid, f"{wed} 11:30").status_code == 201   # back to back is fine


def test_booking_requires_login(client):
    r = client.post("/bookings", json={"service_id": 1, "start_time": f"{next_weekday(2)} 11:00"})
    assert r.status_code in (401, 403)


def test_owner_cannot_book(client):
    owner = make_user(client, "Amy", "amy@mail.com", "owner")
    open_shop(client, owner, 2)
    sid = add_service(client, owner)
    assert book(client, owner, sid, f"{next_weekday(2)} 11:00").status_code == 403


def test_booking_outside_working_hours(client):
    owner = make_user(client, "Amy", "amy@mail.com", "owner")
    customer = make_user(client, "Sam", "sam@mail.com", "customer")
    mon = next_weekday(0)
    open_shop(client, owner, 0)
    sid = add_service(client, owner)

    assert book(client, customer, sid, f"{mon} 03:00").status_code == 400
    assert book(client, customer, sid, f"{mon} 16:45").status_code == 400   # would end after closing
    assert book(client, customer, sid, f"{mon} 09:00").status_code == 201


def test_availability_time_is_normalised(client):
    owner = make_user(client, "Amy", "amy@mail.com", "owner")
    customer = make_user(client, "Sam", "sam@mail.com", "customer")
    mon = next_weekday(0)
    open_shop(client, owner, 0, start="9:00", end="17:00")   # note: "9:00", not "09:00"
    sid = add_service(client, owner)
    assert book(client, customer, sid, f"{mon} 09:00").status_code == 201


def test_cannot_book_in_the_past(client):
    owner = make_user(client, "Amy", "amy@mail.com", "owner")
    customer = make_user(client, "Sam", "sam@mail.com", "customer")
    open_shop(client, owner, 0)          # Mondays 09:00 to 17:00
    sid = add_service(client, owner)

    r = book(client, customer, sid, "2020-01-06 10:00")   # a Monday long ago, otherwise valid
    assert r.status_code == 400
    assert "past" in r.json()["detail"].lower()


def test_bad_time_format_rejected(client):
    owner = make_user(client, "Amy", "amy@mail.com", "owner")
    customer = make_user(client, "Sam", "sam@mail.com", "customer")
    open_shop(client, owner, 0)
    sid = add_service(client, owner)
    assert book(client, customer, sid, "tomorrow at 10").status_code == 422


# ---------- cancelling ----------
def test_cannot_cancel_someone_elses_booking(client):
    owner = make_user(client, "Amy", "amy@mail.com", "owner")
    sam = make_user(client, "Sam", "sam@mail.com", "customer")
    lee = make_user(client, "Lee", "lee@mail.com", "customer")
    open_shop(client, owner, 2)
    sid = add_service(client, owner)
    bid = book(client, sam, sid, f"{next_weekday(2)} 11:00").json()["id"]

    assert client.patch(f"/bookings/{bid}/cancel", headers=lee).status_code == 403
    assert client.patch(f"/bookings/{bid}/cancel", headers=sam).status_code == 200
    assert client.patch(f"/bookings/{bid}/cancel", headers=sam).status_code == 409   # already cancelled


def test_owner_can_cancel_a_booking_in_their_shop(client):
    owner = make_user(client, "Amy", "amy@mail.com", "owner")
    sam = make_user(client, "Sam", "sam@mail.com", "customer")
    open_shop(client, owner, 2)
    sid = add_service(client, owner)
    bid = book(client, sam, sid, f"{next_weekday(2)} 11:00").json()["id"]

    assert client.patch(f"/bookings/{bid}/cancel", headers=owner).status_code == 200
    rows = client.get("/bookings", headers=owner).json()
    assert rows[0]["status"] == "cancelled"
    assert rows[0]["customer"] == "Sam"


# ---------- slots ----------
def test_slots_endpoint(client):
    owner = make_user(client, "Amy", "amy@mail.com", "owner")
    sam = make_user(client, "Sam", "sam@mail.com", "customer")
    mon = next_weekday(0)
    open_shop(client, owner, 0, start="09:00", end="10:00")
    sid = add_service(client, owner)

    slots = client.get(f"/services/{sid}/slots", params={"date": mon}).json()
    assert [s["start_time"][11:] for s in slots] == ["09:00", "09:30"]
    assert all(s["available"] for s in slots)

    book(client, sam, sid, f"{mon} 09:00")
    slots = client.get(f"/services/{sid}/slots", params={"date": mon}).json()
    assert [s["available"] for s in slots] == [False, True]

    # A day with no working hours has no slots
    assert client.get(f"/services/{sid}/slots", params={"date": next_weekday(1)}).json() == []


# ---------- owner tools ----------
def test_owner_manages_services(client):
    owner = make_user(client, "Amy", "amy@mail.com", "owner")
    sam = make_user(client, "Sam", "sam@mail.com", "customer")
    open_shop(client, owner, 2)
    sid = add_service(client, owner)

    # edit
    r = client.put(f"/services/{sid}", headers=owner, json={"name": "Skin fade", "duration_min": 45, "price": 20})
    assert r.status_code == 200
    listed = client.get("/services").json()
    assert listed[0]["name"] == "Skin fade" and listed[0]["duration_min"] == 45

    # customers can't edit or delete
    assert client.put(f"/services/{sid}", headers=sam, json={"name": "x", "duration_min": 5, "price": 1}).status_code == 403
    assert client.delete(f"/services/{sid}", headers=sam).status_code == 403

    # a service with bookings can't be deleted
    book(client, sam, sid, f"{next_weekday(2)} 11:00")
    assert client.delete(f"/services/{sid}", headers=owner).status_code == 409

    # an unused service can
    spare = add_service(client, owner, name="Spare")
    assert client.delete(f"/services/{spare}", headers=owner).status_code == 200
    assert [s["name"] for s in client.get("/services").json()] == ["Skin fade"]


def test_service_validation(client):
    owner = make_user(client, "Amy", "amy@mail.com", "owner")
    bad = client.post("/services", headers=owner, json={"name": "", "duration_min": 30, "price": 10})
    assert bad.status_code == 422
    bad = client.post("/services", headers=owner, json={"name": "Cut", "duration_min": 0, "price": 10})
    assert bad.status_code == 422


def test_working_hours_list_delete_and_overlap(client):
    owner = make_user(client, "Amy", "amy@mail.com", "owner")
    sam = make_user(client, "Sam", "sam@mail.com", "customer")

    tue = open_shop(client, owner, 1)                       # Tue 09:00 to 17:00
    mon = open_shop(client, owner, 0, "09:00", "12:00")     # Mon morning
    assert tue.status_code == 201 and mon.status_code == 201

    # overlapping hours on the same day are refused, touching hours are fine
    assert open_shop(client, owner, 0, "11:00", "14:00").status_code == 409
    assert open_shop(client, owner, 0, "12:00", "14:00").status_code == 201

    listed = client.get("/availability", headers=owner).json()
    assert [(r["day_of_week"], r["start_time"]) for r in listed] == [
        ("Mon", "09:00"), ("Mon", "12:00"), ("Tue", "09:00")]

    assert client.get("/availability", headers=sam).status_code == 403
    assert client.delete(f"/availability/{listed[0]['id']}", headers=owner).status_code == 200
    assert client.delete(f"/availability/{listed[0]['id']}", headers=owner).status_code == 404
    assert len(client.get("/availability", headers=owner).json()) == 2