"""
main.py: the booking app's backend (FastAPI + PostgreSQL).

Sections:
  1. Setup (imports, settings, database connection)
  2. Request models (what each endpoint accepts)
  3. Login and security helpers
  4. Accounts: sign up, log in
  5. Services (public list, owner add / edit / delete)
  6. Working hours (owner) and free slots (public)
  7. Bookings: create, list, cancel
  8. Email, home page redirect, static files

Golden rule: the server enforces EVERY rule. The web page only decides what to show.
"""

# ---------- 1. Setup ----------
import os
import smtplib
from contextlib import asynccontextmanager
from datetime import datetime, timedelta, timezone
from email.message import EmailMessage
from typing import Literal
from zoneinfo import ZoneInfo

import bcrypt
import jwt
import psycopg
from dotenv import load_dotenv
from fastapi import BackgroundTasks, Depends, FastAPI, HTTPException
from fastapi.responses import RedirectResponse
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer
from fastapi.staticfiles import StaticFiles
from psycopg.rows import dict_row
from pydantic import BaseModel, EmailStr, Field

load_dotenv()   # reads DATABASE_URL etc. from the .env file on your laptop
DATABASE_URL = os.environ.get("DATABASE_URL")
SECRET_KEY = os.environ.get("SECRET_KEY", "dev-only-change-me")

DAY_ORDER = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"]   # matches datetime.weekday()
TIME_FORMAT = "%Y-%m-%d %H:%M"
SHOP_TZ = ZoneInfo("Europe/London")   # the shop's clock (the server itself runs on UTC)


def now_local():
    """The current time at the shop, as a plain datetime, to compare with booking times."""
    return datetime.now(SHOP_TZ).replace(tzinfo=None)


def get_db():
    """Open a database connection.
    Always use it as `with get_db() as conn:`. The connection is then closed
    automatically, even if an error happens, and changes are rolled back on error."""
    return psycopg.connect(DATABASE_URL, row_factory=dict_row)


def init_db():
    """On first start (empty database) create the tables from schema.sql."""
    with get_db() as conn:
        exists = conn.execute(
            "SELECT 1 FROM information_schema.tables WHERE table_name = 'users'"
        ).fetchone()
        if not exists:
            schema = os.path.join(os.path.dirname(__file__), "schema.sql")
            with open(schema) as f:
                conn.execute(f.read())
            conn.commit()


@asynccontextmanager
async def lifespan(app):
    init_db()   # runs once when the server starts
    yield


bearer = HTTPBearer()
app = FastAPI(lifespan=lifespan)


# ---------- 2. Request models (FastAPI checks incoming data against these) ----------
class LoginRequest(BaseModel):
    email: str
    password: str


class RegisterRequest(BaseModel):
    name: str
    email: EmailStr
    password: str = Field(min_length=8)
    role: Literal["customer", "owner"]


class ServiceRequest(BaseModel):
    name: str = Field(min_length=1, max_length=80)
    duration_min: int = Field(gt=0, le=480)
    price: float = Field(ge=0)


class BookingRequest(BaseModel):
    service_id: int
    start_time: str   # "2026-12-07 10:00"


class AvailabilityRequest(BaseModel):
    day_of_week: Literal["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"]
    start_time: str   # "09:00"
    end_time: str     # "17:00"


# ---------- 3. Login and security helpers ----------
def get_current_user(creds: HTTPAuthorizationCredentials = Depends(bearer)):
    """Reads the login token from the request. 401 if it is missing, fake or expired."""
    try:
        payload = jwt.decode(creds.credentials, SECRET_KEY, algorithms=["HS256"])
    except jwt.PyJWTError:
        raise HTTPException(status_code=401, detail="Invalid or expired token")
    return {"id": int(payload["sub"]), "role": payload["role"]}


def require_owner(user: dict):
    """403 unless the logged-in user is a business owner."""
    if user["role"] != "owner":
        raise HTTPException(status_code=403, detail="Only owners can do this")


# ---------- 4. Accounts ----------
@app.get("/owner-signup-open")
def owner_signup_open():
    """The sign-up form uses this to know whether to offer 'Business owner'."""
    with get_db() as conn:
        taken = conn.execute("SELECT 1 FROM users WHERE role = 'owner' LIMIT 1").fetchone()
    return {"open": taken is None}


@app.post("/register", status_code=201)
def register(u: RegisterRequest):
    hashed = bcrypt.hashpw(u.password.encode(), bcrypt.gensalt()).decode()
    with get_db() as conn:
        # Friendly check first. The database index "one_owner" is the real lock.
        if u.role == "owner":
            taken = conn.execute("SELECT 1 FROM users WHERE role = 'owner' LIMIT 1").fetchone()
            if taken:
                raise HTTPException(status_code=403, detail="Owner sign-up is closed")
        try:
            cur = conn.execute(
                "INSERT INTO users (name, email, password_hash, role) "
                "VALUES (%s, %s, %s, %s) RETURNING id",
                (u.name, u.email, hashed, u.role),
            )
            new_id = cur.fetchone()["id"]
            conn.commit()
        except psycopg.errors.UniqueViolation as e:
            # Two different rules can trigger this: the email rule or the one-owner rule
            if e.diag.constraint_name == "one_owner":
                raise HTTPException(status_code=403, detail="Owner sign-up is closed")
            raise HTTPException(status_code=409, detail="Email already registered")
    return {"id": new_id, "name": u.name, "email": u.email, "role": u.role}


@app.post("/login")
def login(creds: LoginRequest):
    with get_db() as conn:
        user = conn.execute(
            "SELECT id, name, password_hash, role FROM users WHERE email = %s",
            (creds.email,),
        ).fetchone()

    # Same error for "no such email" and "wrong password", so attackers can't tell which
    if user is None or not bcrypt.checkpw(creds.password.encode(), user["password_hash"].encode()):
        raise HTTPException(status_code=401, detail="Invalid email or password")

    payload = {
        "sub": str(user["id"]),
        "role": user["role"],
        "exp": datetime.now(timezone.utc) + timedelta(hours=1),
    }
    token = jwt.encode(payload, SECRET_KEY, algorithm="HS256")
    return {"access_token": token, "token_type": "bearer", "role": user["role"], "name": user["name"]}


# ---------- 5. Services ----------
@app.get("/services")
def list_services():
    with get_db() as conn:
        return conn.execute(
            "SELECT id, name, duration_min, price FROM services ORDER BY id"
        ).fetchall()


@app.post("/services", status_code=201)
def create_service(s: ServiceRequest, user: dict = Depends(get_current_user)):
    require_owner(user)
    with get_db() as conn:
        cur = conn.execute(
            "INSERT INTO services (name, duration_min, price, owner_id) "
            "VALUES (%s, %s, %s, %s) RETURNING id",
            (s.name.strip(), s.duration_min, s.price, user["id"]),
        )
        new_id = cur.fetchone()["id"]
        conn.commit()
    return {"id": new_id, "name": s.name.strip()}


@app.put("/services/{service_id}")
def update_service(service_id: int, s: ServiceRequest, user: dict = Depends(get_current_user)):
    require_owner(user)
    with get_db() as conn:
        # "AND owner_id = ..." means an owner can only change their own services
        row = conn.execute(
            "UPDATE services SET name = %s, duration_min = %s, price = %s "
            "WHERE id = %s AND owner_id = %s RETURNING id",
            (s.name.strip(), s.duration_min, s.price, service_id, user["id"]),
        ).fetchone()
        if row is None:
            raise HTTPException(status_code=404, detail="Service not found")
        conn.commit()
    return {"id": service_id}


@app.delete("/services/{service_id}")
def delete_service(service_id: int, user: dict = Depends(get_current_user)):
    require_owner(user)
    with get_db() as conn:
        mine = conn.execute(
            "SELECT 1 FROM services WHERE id = %s AND owner_id = %s", (service_id, user["id"])
        ).fetchone()
        if mine is None:
            raise HTTPException(status_code=404, detail="Service not found")
        used = conn.execute(
            "SELECT 1 FROM bookings WHERE service_id = %s LIMIT 1", (service_id,)
        ).fetchone()
        if used:
            # Deleting would erase booking history, so we refuse
            raise HTTPException(status_code=409, detail="This service has bookings, so it can't be deleted")
        conn.execute("DELETE FROM services WHERE id = %s", (service_id,))
        conn.commit()
    return {"deleted": service_id}


# ---------- 6. Working hours and free slots ----------
@app.get("/availability")
def my_availability(user: dict = Depends(get_current_user)):
    require_owner(user)
    with get_db() as conn:
        rows = conn.execute(
            "SELECT id, day_of_week, start_time, end_time FROM availability WHERE owner_id = %s",
            (user["id"],),
        ).fetchall()
    rows.sort(key=lambda r: (DAY_ORDER.index(r["day_of_week"]), r["start_time"]))   # Mon first
    return rows


@app.post("/availability", status_code=201)
def set_availability(a: AvailabilityRequest, user: dict = Depends(get_current_user)):
    require_owner(user)
    try:
        start = datetime.strptime(a.start_time, "%H:%M")
        end = datetime.strptime(a.end_time, "%H:%M")
    except ValueError:
        raise HTTPException(status_code=422, detail="Use HH:MM format")
    if start >= end:
        raise HTTPException(status_code=422, detail="Start must be before end")

    # Save the cleaned-up form ("9:00" becomes "09:00") so text comparisons stay reliable
    start_text, end_text = start.strftime("%H:%M"), end.strftime("%H:%M")

    with get_db() as conn:
        # Two blocks on the same day must not overlap, or slots would be listed twice
        clash = conn.execute(
            "SELECT 1 FROM availability "
            "WHERE owner_id = %s AND day_of_week = %s AND start_time < %s AND end_time > %s",
            (user["id"], a.day_of_week, end_text, start_text),
        ).fetchone()
        if clash:
            raise HTTPException(status_code=409, detail="Those hours overlap hours you already set for that day")
        cur = conn.execute(
            "INSERT INTO availability (day_of_week, start_time, end_time, owner_id) "
            "VALUES (%s, %s, %s, %s) RETURNING id",
            (a.day_of_week, start_text, end_text, user["id"]),
        )
        new_id = cur.fetchone()["id"]
        conn.commit()
    return {"id": new_id}


@app.delete("/availability/{availability_id}")
def delete_availability(availability_id: int, user: dict = Depends(get_current_user)):
    require_owner(user)
    with get_db() as conn:
        row = conn.execute(
            "DELETE FROM availability WHERE id = %s AND owner_id = %s RETURNING id",
            (availability_id, user["id"]),
        ).fetchone()
        if row is None:
            raise HTTPException(status_code=404, detail="Hours not found")
        conn.commit()
    return {"deleted": availability_id}


@app.get("/services/{service_id}/slots")
def get_slots(service_id: int, date: str):
    """Public: every slot on a day, each marked available or not."""
    try:
        day = datetime.strptime(date, "%Y-%m-%d")
    except ValueError:
        raise HTTPException(status_code=422, detail="Use YYYY-MM-DD")
    day_name = DAY_ORDER[day.weekday()]

    with get_db() as conn:
        service = conn.execute(
            "SELECT duration_min, owner_id FROM services WHERE id = %s", (service_id,)
        ).fetchone()
        if service is None:
            raise HTTPException(status_code=404, detail="Service not found")
        hours = conn.execute(
            "SELECT start_time, end_time FROM availability "
            "WHERE owner_id = %s AND day_of_week = %s ORDER BY start_time",
            (service["owner_id"], day_name),
        ).fetchall()
        taken = conn.execute(
            "SELECT bookings.start_time, bookings.end_time FROM bookings "
            "JOIN services ON bookings.service_id = services.id "
            "WHERE services.owner_id = %s AND bookings.status = 'confirmed' "
            "AND bookings.start_time LIKE %s",
            (service["owner_id"], date + "%"),
        ).fetchall()

    step = timedelta(minutes=service["duration_min"])
    slots = []
    for h in hours:
        cur = datetime.strptime(f"{date} {h['start_time']}", TIME_FORMAT)
        closing = datetime.strptime(f"{date} {h['end_time']}", TIME_FORMAT)
        while cur + step <= closing:
            s = cur.strftime(TIME_FORMAT)
            e = (cur + step).strftime(TIME_FORMAT)
            free = not any(s < t["end_time"] and e > t["start_time"] for t in taken)
            slots.append({"start_time": s, "end_time": e, "available": free})
            cur += step
    return slots


# ---------- 7. Bookings ----------
@app.post("/bookings", status_code=201)
def create_booking(b: BookingRequest, background: BackgroundTasks, user: dict = Depends(get_current_user)):
    if user["role"] != "customer":
        raise HTTPException(status_code=403, detail="Only customers can book")

    try:
        start = datetime.strptime(b.start_time, TIME_FORMAT)
    except ValueError:
        raise HTTPException(status_code=422, detail="Use YYYY-MM-DD HH:MM")
    if start <= now_local():
        raise HTTPException(status_code=400, detail="Can't book a time in the past")

    with get_db() as conn:
        service = conn.execute(
            "SELECT duration_min, owner_id FROM services WHERE id = %s", (b.service_id,)
        ).fetchone()
        if service is None:
            raise HTTPException(status_code=404, detail="Service not found")

        end = start + timedelta(minutes=service["duration_min"])
        start_text, end_text = start.strftime(TIME_FORMAT), end.strftime(TIME_FORMAT)
        if end.date() != start.date():
            raise HTTPException(status_code=400, detail="Booking must end the same day")

        # The booking must fit inside one block of the owner's working hours
        in_hours = conn.execute(
            "SELECT 1 FROM availability "
            "WHERE owner_id = %s AND day_of_week = %s AND start_time <= %s AND end_time >= %s",
            (service["owner_id"], DAY_ORDER[start.weekday()],
             start.strftime("%H:%M"), end.strftime("%H:%M")),
        ).fetchone()
        if not in_hours:
            raise HTTPException(status_code=400, detail="Outside working hours")

        # Bookings for the same owner queue up here (the lock lasts until this transaction ends).
        # Without it, two people tapping the same time at the same instant could both get it.
        conn.execute("SELECT pg_advisory_xact_lock(%s)", (service["owner_id"],))

        # The overlap rule: new start < existing end AND new end > existing start
        conflict = conn.execute(
            "SELECT bookings.id FROM bookings "
            "JOIN services ON bookings.service_id = services.id "
            "WHERE services.owner_id = %s AND bookings.status = 'confirmed' "
            "AND %s < bookings.end_time AND %s > bookings.start_time",
            (service["owner_id"], start_text, end_text),
        ).fetchone()
        if conflict:
            raise HTTPException(status_code=409, detail="Time slot already booked")

        cur = conn.execute(
            "INSERT INTO bookings (customer_id, service_id, start_time, end_time, status) "
            "VALUES (%s, %s, %s, %s, 'confirmed') RETURNING id",
            (user["id"], b.service_id, start_text, end_text),
        )
        new_id = cur.fetchone()["id"]
        conn.commit()
        email = conn.execute("SELECT email FROM users WHERE id = %s", (user["id"],)).fetchone()["email"]

    background.add_task(send_email, email, "Booking confirmed", f"Your booking is confirmed for {start_text}.")
    return {"id": new_id, "end_time": end_text}


@app.get("/bookings")
def my_bookings(user: dict = Depends(get_current_user)):
    """Customers get their own bookings. Owners get every booking for their services."""
    with get_db() as conn:
        if user["role"] == "customer":
            return conn.execute(
                "SELECT bookings.id, services.name AS service, "
                "bookings.start_time, bookings.end_time, bookings.status "
                "FROM bookings JOIN services ON bookings.service_id = services.id "
                "WHERE bookings.customer_id = %s ORDER BY bookings.start_time",
                (user["id"],),
            ).fetchall()
        return conn.execute(
            "SELECT bookings.id, users.name AS customer, services.name AS service, "
            "bookings.start_time, bookings.end_time, bookings.status "
            "FROM bookings "
            "JOIN services ON bookings.service_id = services.id "
            "JOIN users ON bookings.customer_id = users.id "
            "WHERE services.owner_id = %s ORDER BY bookings.start_time",
            (user["id"],),
        ).fetchall()


@app.patch("/bookings/{booking_id}/cancel")
def cancel_booking(booking_id: int, user: dict = Depends(get_current_user)):
    """A customer can cancel their own booking. The shop owner can cancel bookings in their shop."""
    with get_db() as conn:
        booking = conn.execute(
            "SELECT bookings.customer_id, bookings.status, services.owner_id "
            "FROM bookings JOIN services ON bookings.service_id = services.id "
            "WHERE bookings.id = %s",
            (booking_id,),
        ).fetchone()
        if booking is None:
            raise HTTPException(status_code=404, detail="Booking not found")

        is_the_customer = booking["customer_id"] == user["id"]
        is_the_shop_owner = user["role"] == "owner" and booking["owner_id"] == user["id"]
        if not (is_the_customer or is_the_shop_owner):
            raise HTTPException(status_code=403, detail="Not your booking")
        if booking["status"] == "cancelled":
            raise HTTPException(status_code=409, detail="Already cancelled")

        conn.execute("UPDATE bookings SET status = 'cancelled' WHERE id = %s", (booking_id,))
        conn.commit()
    return {"id": booking_id, "status": "cancelled"}


# ---------- 8. Email, home page, static files ----------
def send_email(to: str, subject: str, body: str):
    """Without EMAIL_USER and EMAIL_PASSWORD it just prints the email (safe for development).
    Render blocks SMTP, so this gets replaced with an HTTPS email service in a later step."""
    sender = os.environ.get("EMAIL_USER")
    password = os.environ.get("EMAIL_PASSWORD")
    if not sender or not password:
        print(f"[email not sent] To: {to} | {subject}\n{body}")
        return
    msg = EmailMessage()
    msg["From"] = sender
    msg["To"] = to
    msg["Subject"] = subject
    msg.set_content(body)
    with smtplib.SMTP_SSL("smtp.gmail.com", 465) as server:
        server.login(sender, password)
        server.send_message(msg)


@app.get("/", include_in_schema=False)
def home():
    return RedirectResponse("/app/")


# Must stay last: serves the web pages from the static folder at /app/
app.mount("/app", StaticFiles(directory="static", html=True), name="static")