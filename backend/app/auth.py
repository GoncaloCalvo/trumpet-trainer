"""Authentication: password hashing + JWT bearer tokens (M6a).

Chosen mechanism (locked with the user): stateless JWT bearer tokens. Login
returns a signed token the SPA stores and replays as `Authorization: Bearer`.
No server-side session store — the token *is* the session.

Two dependencies are exported so accounts can stay optional (a locked M6
decision): `get_current_user_optional` returns `User | None` and is used by the
library/upload routes so logged-out practice keeps working; `get_current_user`
requires a valid token (used by `/auth/me`, and by the M6b stats routes later).
"""
from __future__ import annotations

import os
from datetime import datetime, timedelta, timezone

import bcrypt
import jwt
from fastapi import Depends, HTTPException, status
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer
from sqlalchemy.orm import Session

from .db import get_db
from .models import User

_JWT_ALG = "HS256"
_TOKEN_TTL = timedelta(days=7)

# Secret: production MUST set TT_JWT_SECRET (see backend/README.md). The dev
# fallback is deliberately long (>=32 bytes) so pyjwt 2.13's key-length check is
# happy out of the box; it is NOT a secret and rotating it invalidates tokens.
_DEV_SECRET = "trumpet-trainer-dev-secret-change-me-please-0123456789"
JWT_SECRET = os.environ.get("TT_JWT_SECRET", _DEV_SECRET)


def _pw_bytes(plain: str) -> bytes:
    # bcrypt only considers the first 72 bytes; truncate explicitly so hashing
    # and verification always agree and an over-long input never raises.
    return plain.encode("utf-8")[:72]


def hash_password(plain: str) -> str:
    return bcrypt.hashpw(_pw_bytes(plain), bcrypt.gensalt()).decode("utf-8")


def verify_password(plain: str, hashed: str) -> bool:
    try:
        return bcrypt.checkpw(_pw_bytes(plain), hashed.encode("utf-8"))
    except ValueError:
        # Malformed/legacy hash on record — treat as a failed login, never 500.
        return False


def create_access_token(user: User) -> str:
    now = datetime.now(timezone.utc)
    payload = {
        "sub": str(user.id),
        "email": user.email,
        "iat": now,
        "exp": now + _TOKEN_TTL,
    }
    return jwt.encode(payload, JWT_SECRET, algorithm=_JWT_ALG)


def _user_from_token(token: str, db: Session) -> User | None:
    try:
        payload = jwt.decode(token, JWT_SECRET, algorithms=[_JWT_ALG])
    except jwt.PyJWTError:
        return None  # expired, tampered, or malformed
    sub = payload.get("sub")
    try:
        uid = int(sub)
    except (TypeError, ValueError):
        return None
    return db.get(User, uid)


# auto_error=False so a missing/garbled header yields None instead of a 403 —
# the optional dependency needs to fall through to anonymous.
_bearer = HTTPBearer(auto_error=False)


def get_current_user_optional(
    creds: HTTPAuthorizationCredentials | None = Depends(_bearer),
    db: Session = Depends(get_db),
) -> User | None:
    if creds is None:
        return None
    return _user_from_token(creds.credentials, db)


def get_current_user(
    user: User | None = Depends(get_current_user_optional),
) -> User:
    if user is None:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Not authenticated",
            headers={"WWW-Authenticate": "Bearer"},
        )
    return user
