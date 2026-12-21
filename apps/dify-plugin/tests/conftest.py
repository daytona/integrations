import os
import sys

# The plugin runtime runs from the app directory, importing `_client`, `provider` and
# `tools` as top-level modules.
APP_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, APP_DIR)

# Production imports dify_plugin (and with it the gevent patch) before anything else
# (main.py); do the same so the tests run the plugin the way Dify does.
import dify_plugin  # noqa: F401
