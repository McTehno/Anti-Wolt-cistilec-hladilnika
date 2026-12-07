"""
Centralizirano nalaganje korenske datoteke `.env` za vse komponente paketa `food_prices`.

Vsak samostojni proces (`app.py`, `grpc_server.py`, `pipe_server.py`, `ai_advisor.py`)
se lahko zažene neodvisno v svojem terminalu. S tem skupnim pomočnikom zagotovimo,
da vsi procesi enotno in predvidljivo preberejo konfiguracijo iz `.env` v korenu projekta,
ne da bi podvajali logiko razčlenjevanja.
"""

import os

# Pot do enotne .env datoteke v korenski mapi projekta
ENV_FILE = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".env"))


def load_project_env() -> str:
    """
    Naloži okoljske spremenljivke iz korenske datoteke `.env`, če ta obstaja.

    Uporablja `python-dotenv`, če je nameščen, sicer pa uporabi vgrajeni rezervni
    razčlenjevalnik. Ker uporablja `override=False` oz. `os.environ.setdefault`,
    obstoječe spremenljivke v terminalu nikoli niso prepisane.
    """
    try:
        from dotenv import load_dotenv
        load_dotenv(dotenv_path=ENV_FILE, override=False)
    except ImportError:
        # Če knjižnica python-dotenv ni nameščena, ročno preberemo preproste pare KLJUC=VREDNOST
        if os.path.exists(ENV_FILE):
            with open(ENV_FILE, "r", encoding="utf-8") as fh:
                for line in fh:
                    stripped = line.strip()
                    if stripped and not stripped.startswith("#") and "=" in stripped:
                        key, value = stripped.split("=", 1)
                        os.environ.setdefault(key.strip(), value.strip().strip('"').strip("'"))

    return ENV_FILE
