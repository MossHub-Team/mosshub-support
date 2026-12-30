"""Interactive user or staff client. Python 3.10+, standard library."""
import argparse
import sys
import getpass
import http.cookiejar
import json
import urllib.request
from urllib.parse import urlsplit

class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None

def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('origin')
    parser.add_argument('name')
    parser.add_argument('--password-stdin',action='store_true')
    args = parser.parse_args()
    url = urlsplit(args.origin)
    if url.username or url.password or not url.hostname or url.path not in ('','/') or url.query or url.fragment:
        parser.error('Expected origin without credentials')
    if url.scheme != 'https' and not (url.scheme=='http' and url.hostname in ('127.0.0.1','localhost','::1')):
        parser.error('Use HTTPS or localhost')
    proxy = urllib.request.ProxyHandler({}) if url.hostname in ('localhost','127.0.0.1','::1') else urllib.request.ProxyHandler()
    client = urllib.request.build_opener(proxy, NoRedirect(), urllib.request.HTTPCookieProcessor(http.cookiejar.CookieJar()))
    def api(action, **fields):
        data = json.dumps(dict(action=action, **fields)).encode()
        req = urllib.request.Request(args.origin.rstrip('/')+'/api',data,{'Content-Type':'application/json'})
        with client.open(req,timeout=10) as response:
            return json.load(response)
    me = api('login',name=args.name,password=sys.stdin.readline().rstrip('\r\n') if args.password_stdin and not sys.stdin.isatty() else getpass.getpass('Password: '))
    print(me['role'], '· /invite NAME · /accept · /end · Enter to refresh · /quit')
    try:
        while True:
            state = api('poll')
            room = state.get('room')
            print(state['state'],state.get('name',''))
            for msg in state.get('messages',[]):
                print(msg['name'],json.dumps(msg['text'],ensure_ascii=False))
            line = input('> ').strip()
            if line == '/quit':
                break
            try:
                if line.startswith('/invite '):
                    api('invite', email=line[8:].strip())
                elif line in ('/accept','/end'):
                    api(line[1:],room=room)
                elif line:
                    api('send',room=room,text=line)
            except urllib.error.HTTPError as exc:
                print('Request rejected:',exc.code)
    finally:
        api('logout')

if __name__ == '__main__':
    main()
