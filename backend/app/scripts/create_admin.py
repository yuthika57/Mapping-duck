"""Create an admin account, or make an existing account an admin.

On the VM:
    sudo docker compose exec backend python -m app.scripts.create_admin you@example.com
The password is read from the terminal (never from the command line, so it
does not end up in shell history).
"""

import getpass
import sys

from sqlalchemy import select

from app.auth.security import hash_password
from app.db import get_engine, get_session
from app.models import ROLE_ADMIN, User


def main() -> int:
    if len(sys.argv) != 2:
        print("usage: python -m app.scripts.create_admin EMAIL", file=sys.stderr)
        return 2
    email = sys.argv[1].strip().lower()
    get_engine()
    db = next(get_session())
    user = db.scalar(select(User).where(User.email == email))
    if user is None:
        password = getpass.getpass("New admin password (8+ characters): ")
        if len(password) < 8:
            print("Password too short.", file=sys.stderr)
            return 1
        user = User(email=email, password_hash=hash_password(password), role=ROLE_ADMIN)
        db.add(user)
    else:
        user.role = ROLE_ADMIN
    db.commit()
    print("Admin account ready.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
