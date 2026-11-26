"""Locations of the Studio application, wallpaper Hub and optional Android host."""
import os
from pathlib import Path

STUDIO = Path(__file__).resolve().parents[2]
HUB = Path(os.environ.get("WWP_HUB_ROOT") or STUDIO.parent / "WorldWallPaper-Hub").resolve()
HOST = Path(os.environ.get("WWP_HOST_ROOT") or STUDIO.parent / "WorldWallpaper").resolve()
MARKETING = Path(os.environ.get("WWP_MARKETING_ROOT") or HOST / "marketing").resolve()
