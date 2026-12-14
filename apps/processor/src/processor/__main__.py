import argparse
import sys
from pathlib import Path

import uvicorn
from pydantic import ValidationError

from .config import Settings


def main() -> None:
    parser = argparse.ArgumentParser(prog="processor")
    parser.add_argument(
        "--check", action="store_true", help="validate the environment and exit (0 when valid)"
    )
    parser.add_argument("--reload", action="store_true", help="restart on code changes")
    args = parser.parse_args()

    try:
        settings = Settings()
    except ValidationError as error:
        # Names and reasons only; values may be secrets.
        problems = "\n".join(
            f"  - {'.'.join(map(str, e['loc'])).upper()}: {e['msg']}" for e in error.errors()
        )
        sys.exit(f"Invalid environment configuration:\n{problems}")

    if args.check:
        print("Environment configuration is valid.")
        return

    uvicorn.run(
        "processor.app:create_app",
        factory=True,
        host=settings.processor_host,
        port=settings.processor_port,
        reload=args.reload,
        reload_dirs=[str(Path(__file__).parent)] if args.reload else None,
        log_level=settings.log_level.lower(),
        # create_app configures logging, including uvicorn's own loggers. The only routes are
        # health checks that run every few seconds, so access logging would be pure noise.
        log_config=None,
        access_log=False,
        timeout_graceful_shutdown=None,
    )


if __name__ == "__main__":
    main()
