"""FastAPI entry point for Mapping Duck.

Feature routers (auth, upload, maps, ...) are added here as they are built.
"""

import os

from fastapi import FastAPI, Request
from fastapi.exceptions import RequestValidationError
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse

from app.admin.router import router as admin_router
from app.auth.router import router as auth_router
from app.contradictions.router import router as contradictions_router
from app.db import database_is_up
from app.exams.router import router as exams_router
from app.explain.disputes import router as disputes_router
from app.explain.hints import router as hints_router
from app.explain.recheck import router as recheck_router
from app.explain.router import router as explain_router
from app.maps.router import router as maps_router
from app.notebook.router import router as notebook_router
from app.quizzes.router import router as quizzes_router
from app.search.router import router as search_router
from app.sharing.router import router as sharing_router
from app.uploads.router import router as uploads_router

app = FastAPI(title="Mapping Duck API")
app.include_router(auth_router)
app.include_router(admin_router)
app.include_router(uploads_router)
app.include_router(maps_router)
app.include_router(quizzes_router)
app.include_router(contradictions_router)
app.include_router(explain_router)
app.include_router(exams_router)
app.include_router(hints_router)
app.include_router(disputes_router)
app.include_router(recheck_router)
app.include_router(search_router)
app.include_router(notebook_router)
app.include_router(sharing_router)


@app.exception_handler(RequestValidationError)
def validation_error(_request: Request, exc: RequestValidationError) -> JSONResponse:
    """FastAPI's default 422 copies the rejected value back ("input"), which
    would echo passwords, search text and injection attempts. Keep only where
    the problem is and a fixed message."""
    errors = [{"loc": list(e.get("loc", [])), "msg": e.get("msg", ""), "type": e.get("type", "")}
              for e in exc.errors()]
    return JSONResponse(status_code=422, content={"detail": errors})

# The browser calls the API through the Vite proxy in development, so CORS
# only matters when the frontend is served from another origin.
_origins = [o.strip() for o in os.environ.get("CORS_ORIGINS", "").split(",") if o.strip()]
if _origins:
    app.add_middleware(
        CORSMiddleware,
        allow_origins=_origins,
        allow_credentials=True,
        allow_methods=["*"],
        allow_headers=["*"],
    )


@app.get("/api/health")
def health() -> dict:
    """Liveness check for Compose, the deploy job and the frontend.

    Returns 200 even when MySQL is down, and says so in `database`,
    so a broken database shows up as a clear message instead of a crash.
    """
    return {
        "status": "ok",
        "database": "ok" if database_is_up() else "unavailable",
    }
