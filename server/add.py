"""Provision a local user without placing passwords in shell history."""
from pathlib import Path
from getpass import getpass
from subprocess import run
import sys

if len(sys.argv)!=3 or sys.argv[2] not in ('user','staff'):
    raise SystemExit('python server/add.py NAME user|staff')
password=getpass('Password (12-256 characters): ')
if password!=getpass('Repeat password: '):
    raise SystemExit('Passwords differ')
run(['node',str(Path(__file__).with_name('main.mjs')),'add',*sys.argv[1:]],input=password.encode(),check=True)
