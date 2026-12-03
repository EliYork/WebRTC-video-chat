"""Compatibility entry point for existing operators."""
from pathlib import Path
import runpy

if __name__ == "__main__":
    runpy.run_path(str(Path(__file__).with_name("deploy-web-update.py")), run_name="__main__")
