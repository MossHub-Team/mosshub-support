"""Open Support Desk in a dedicated Chromium app window or the default browser."""
import argparse
import os
from pathlib import Path
import shutil
import subprocess
from urllib.parse import urlsplit
import webbrowser

args=argparse.ArgumentParser()
args.add_argument('origin')
site=args.parse_args().origin
u=urlsplit(site)
if not u.hostname or u.username or u.password or u.query or u.fragment or u.path not in ('','/'):
    args.error('Expected a site origin')
if u.scheme!='https' and not (u.scheme=='http' and u.hostname in ('localhost','127.0.0.1','::1')):
    args.error('HTTPS required outside localhost')
paths=[Path('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome')]
for root in ('ProgramFiles','ProgramFiles(x86)'):
    if root in os.environ:
        paths.append(Path(os.environ[root])/'Microsoft/Edge/Application/msedge.exe')
for exe in ('chromium','google-chrome','microsoft-edge'):
    if location:=shutil.which(exe):
        paths.append(Path(location))
for path in paths:
    if path.is_file():
        subprocess.Popen([str(path),'--app='+site])
        break
else:
    webbrowser.open(site)
