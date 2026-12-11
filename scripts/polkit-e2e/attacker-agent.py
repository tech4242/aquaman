#!/usr/bin/python3
# A hand-written polkit authentication agent, run as an ordinary user.
# usage: agent.py <pid-to-register-for | session> <mode>   ('session' = the logind session in $XDG_SESSION_ID)
#   mode dismiss : answer BeginAuthentication with the Cancelled error (what a GUI agent does on "Cancel")
#   mode lie     : return success from BeginAuthentication without authenticating anybody
#   mode respond : call Authority.AuthenticationAgentResponse2 itself (as the user), then return success
#   mode respond1: same with the legacy AuthenticationAgentResponse
#   mode hang    : never answer
import sys, os
from gi.repository import Gio, GLib
target = sys.argv[1]; mode = sys.argv[2]
pid = int(target) if target.isdigit() else 0
def start_time(pid):
    s = open('/proc/%d/stat' % pid).read()
    return int(s[s.rindex(')')+2:].split()[19])
bus = Gio.bus_get_sync(Gio.BusType.SYSTEM, None)
XML = '''<node><interface name="org.freedesktop.PolicyKit1.AuthenticationAgent">
<method name="BeginAuthentication"><arg type="s" direction="in"/><arg type="s" direction="in"/><arg type="s" direction="in"/>
<arg type="a{ss}" direction="in"/><arg type="s" direction="in"/><arg type="a(sa{sv})" direction="in"/></method>
<method name="CancelAuthentication"><arg type="s" direction="in"/></method></interface></node>'''
def log(*a):
    print('[agent]', *a, flush=True)
def on_call(conn, sender, path, iface, method, params, inv):
    if method == 'CancelAuthentication':
        log('CancelAuthentication', params.unpack()); inv.return_value(None); return
    action, message, icon, details, cookie, identities = params.unpack()
    log('BeginAuthentication action=%r' % action)
    log('  message=%r' % message)
    log('  details=%r' % details)
    log('  identities=%r' % (identities,))
    if mode == 'dismiss':
        inv.return_dbus_error('org.freedesktop.PolicyKit1.Error.Cancelled', 'User dismissed'); return
    if mode == 'hang':
        return
    if mode in ('respond', 'respond1'):
        ident = GLib.Variant('(sa{sv})', ('unix-user', {'uid': GLib.Variant('u', os.getuid())}))
        try:
            if mode == 'respond':
                args = GLib.Variant.new_tuple(GLib.Variant('u', os.getuid()), GLib.Variant('s', cookie), ident)
                m = 'AuthenticationAgentResponse2'
            else:
                args = GLib.Variant.new_tuple(GLib.Variant('s', cookie), ident)
                m = 'AuthenticationAgentResponse'
            bus.call_sync('org.freedesktop.PolicyKit1', '/org/freedesktop/PolicyKit1/Authority',
                          'org.freedesktop.PolicyKit1.Authority', m, args, None, 0, -1, None)
            log(m, 'ACCEPTED by polkitd')
        except GLib.Error as e:
            log(m, 'REFUSED:', e.message)
    inv.return_value(None)
node = Gio.DBusNodeInfo.new_for_xml(XML)
bus.register_object('/test/Agent', node.interfaces[0], on_call, None, None)
if target == 'session':
    subj = GLib.Variant('(sa{sv})', ('unix-session', {'session-id': GLib.Variant('s', os.environ['XDG_SESSION_ID'])}))
else:
  subj = GLib.Variant('(sa{sv})', ('unix-process', {'pid': GLib.Variant('u', pid), 'start-time': GLib.Variant('t', start_time(pid))}))
try:
    bus.call_sync('org.freedesktop.PolicyKit1', '/org/freedesktop/PolicyKit1/Authority', 'org.freedesktop.PolicyKit1.Authority',
              'RegisterAuthenticationAgent', GLib.Variant.new_tuple(subj, GLib.Variant('s', 'en_US.UTF-8'), GLib.Variant('s', '/test/Agent')), None, 0, -1, None)
    log('registered for', target, os.environ.get('XDG_SESSION_ID'), 'as uid', os.getuid())
except GLib.Error as e:
    log('RegisterAuthenticationAgent REFUSED:', e.message); sys.exit(1)
GLib.MainLoop().run()
