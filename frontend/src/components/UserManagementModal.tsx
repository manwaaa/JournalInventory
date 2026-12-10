import React, { useEffect, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import { Users, X, Search, KeyRound, Trash2, Shield, Check, Ban, RefreshCw } from 'lucide-react';

interface ManagedUser {
  username: string;
  role: 'admin' | 'staff';
  status: 'pending' | 'approved' | 'rejected';
  createdAt: string;
  approvedAt?: string | null;
  approvedBy?: string | null;
}

interface UserStats {
  total: number;
  pending: number;
  approvedStaff: number;
  admins: number;
}

interface UserManagementModalProps {
  isOpen: boolean;
  onClose: () => void;
  currentUsername: string;
  onPendingCountChange?: (count: number) => void;
}

type StatusFilter = 'all' | 'pending' | 'approved' | 'rejected';

export const UserManagementModal: React.FC<UserManagementModalProps> = ({
  isOpen,
  onClose,
  currentUsername,
  onPendingCountChange
}) => {
  const [users, setUsers] = useState<ManagedUser[]>([]);
  const [stats, setStats] = useState<UserStats>({ total: 0, pending: 0, approvedStaff: 0, admins: 0 });
  const [filter, setFilter] = useState<StatusFilter>('all');
  const [search, setSearch] = useState('');
  const [loading, setLoading] = useState(false);
  const [busyUser, setBusyUser] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [resetTarget, setResetTarget] = useState<string | null>(null);
  const [resetPasswordVal, setResetPasswordVal] = useState('');

  const authHeaders = () => {
    const token = localStorage.getItem('journal_auth_token') || '';
    return {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`
    };
  };

  const fetchUsers = async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetch('/api/auth/admin/users', { headers: authHeaders() });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Failed to load users');
      setUsers(data.users || []);
      const nextStats: UserStats = data.stats || {
        total: (data.users || []).length,
        pending: (data.users || []).filter((u: ManagedUser) => u.status === 'pending').length,
        approvedStaff: (data.users || []).filter((u: ManagedUser) => u.status === 'approved' && u.role !== 'admin').length,
        admins: (data.users || []).filter((u: ManagedUser) => u.status === 'approved' && u.role === 'admin').length
      };
      setStats(nextStats);
      onPendingCountChange?.(nextStats.pending);
    } catch (err: any) {
      setError(err.message || 'Could not load user accounts.');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (isOpen) {
      setFeedback(null);
      setError(null);
      fetchUsers();
    }
  }, [isOpen]);

  const filteredUsers = useMemo(() => {
    const q = search.trim().toLowerCase();
    return users.filter(u => {
      if (filter !== 'all' && u.status !== filter) return false;
      if (q) {
        return u.username.toLowerCase().includes(q) || u.role.toLowerCase().includes(q) || u.status.toLowerCase().includes(q);
      }
      return true;
    });
  }, [users, filter, search]);

  const runAction = async (username: string, fn: () => Promise<void>, successMsg?: string) => {
    setBusyUser(username);
    setError(null);
    setFeedback(null);
    try {
      await fn();
      if (successMsg) setFeedback(successMsg);
      await fetchUsers();
    } catch (err: any) {
      setError(err.message || 'Action failed');
    } finally {
      setBusyUser(null);
    }
  };

  const handleApprove = (username: string) =>
    runAction(
      username,
      async () => {
        const res = await fetch(`/api/auth/admin/users/${encodeURIComponent(username)}/approve`, {
          method: 'POST',
          headers: authHeaders(),
          body: JSON.stringify({})
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Approve failed');
      },
      `Approved ${username}.`
    );

  const handleReject = (username: string) =>
    runAction(
      username,
      async () => {
        const res = await fetch(`/api/auth/admin/users/${encodeURIComponent(username)}/reject`, {
          method: 'POST',
          headers: authHeaders()
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Suspend failed');
      },
      `Suspended ${username}.`
    );

  const handleRoleChange = (username: string, role: 'admin' | 'staff') =>
    runAction(
      username,
      async () => {
        const res = await fetch(`/api/auth/admin/users/${encodeURIComponent(username)}/role`, {
          method: 'POST',
          headers: authHeaders(),
          body: JSON.stringify({ role })
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Role update failed');
      },
      `Updated ${username} role to ${role.toUpperCase()}.`
    );

  const handleResetPasswordSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!resetTarget) return;
    if (resetPasswordVal.length < 4) {
      setError('New password must be at least 4 characters.');
      return;
    }
    const target = resetTarget;
    const pw = resetPasswordVal;
    await runAction(
      target,
      async () => {
        const res = await fetch(`/api/auth/admin/users/${encodeURIComponent(target)}/reset-password`, {
          method: 'POST',
          headers: authHeaders(),
          body: JSON.stringify({ newPassword: pw })
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Password reset failed');
      },
      `Password reset for ${target}.`
    );
    setResetTarget(null);
    setResetPasswordVal('');
  };

  const handleDelete = (username: string) => {
    if (!window.confirm(`Delete operator account "${username}" permanently?`)) return;
    runAction(
      username,
      async () => {
        const res = await fetch(`/api/auth/admin/users/${encodeURIComponent(username)}`, {
          method: 'DELETE',
          headers: authHeaders()
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Delete failed');
      },
      `Deleted ${username}.`
    );
  };

  if (!isOpen) return null;

  const formatDate = (iso?: string | null) => {
    if (!iso) return '—';
    const d = new Date(iso);
    if (isNaN(d.getTime())) return '—';
    return d.toLocaleDateString();
  };

  return createPortal(
    <div
      className="fixed inset-0 z-[10000] bg-slate-950/60 backdrop-blur-xs flex items-center justify-center p-4"
      onClick={onClose}
    >
      <div
        className="w-full max-w-4xl max-h-[88vh] bg-white rounded-2xl shadow-2xl border border-slate-200 flex flex-col overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="px-6 py-4 border-b border-slate-100 flex items-center justify-between">
          <div className="flex items-center space-x-2.5">
            <div className="w-8 h-8 rounded-xl bg-indigo-50 text-indigo-600 flex items-center justify-center border border-indigo-100">
              <Users className="w-4 h-4" />
            </div>
            <h2 className="text-base font-extrabold text-slate-900">User Management &amp; Approvals</h2>
          </div>
          <div className="flex items-center space-x-1.5">
            <button
              type="button"
              onClick={fetchUsers}
              disabled={loading}
              className="p-2 rounded-lg text-slate-400 hover:text-slate-700 hover:bg-slate-100 transition-colors cursor-pointer"
              title="Refresh users"
            >
              <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} />
            </button>
            <button
              type="button"
              onClick={onClose}
              className="p-2 rounded-lg text-slate-400 hover:text-slate-700 hover:bg-slate-100 transition-colors cursor-pointer"
              title="Close"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* Body */}
        <div className="p-6 flex-1 min-h-0 flex flex-col gap-4 overflow-hidden">
          {/* 4 KPI Cards */}
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 shrink-0">
            <div className="p-3.5 rounded-xl bg-slate-50/70 border border-slate-200/90">
              <div className="text-[10px] font-bold uppercase tracking-wider text-slate-500">TOTAL USERS</div>
              <div className="text-xl font-black text-slate-900 mt-0.5">{stats.total}</div>
            </div>
            <div className="p-3.5 rounded-xl bg-amber-50/70 border border-amber-200/90">
              <div className="text-[10px] font-bold uppercase tracking-wider text-amber-700">PENDING APPROVAL</div>
              <div className="text-xl font-black text-amber-600 mt-0.5">{stats.pending}</div>
            </div>
            <div className="p-3.5 rounded-xl bg-emerald-50/70 border border-emerald-200/90">
              <div className="text-[10px] font-bold uppercase tracking-wider text-emerald-700">APPROVED STAFF</div>
              <div className="text-xl font-black text-emerald-600 mt-0.5">{stats.approvedStaff}</div>
            </div>
            <div className="p-3.5 rounded-xl bg-blue-50/70 border border-blue-200/90">
              <div className="text-[10px] font-bold uppercase tracking-wider text-blue-700">ADMINS</div>
              <div className="text-xl font-black text-blue-600 mt-0.5">{stats.admins}</div>
            </div>
          </div>

          {/* Alerts */}
          {error && (
            <div className="px-3.5 py-2 rounded-xl bg-rose-50 border border-rose-200 text-rose-700 text-xs font-semibold shrink-0">
              {error}
            </div>
          )}
          {feedback && (
            <div className="px-3.5 py-2 rounded-xl bg-emerald-50 border border-emerald-200 text-emerald-800 text-xs font-semibold shrink-0">
              {feedback}
            </div>
          )}

          {/* Inline Password Reset Bar */}
          {resetTarget && (
            <form
              onSubmit={handleResetPasswordSubmit}
              className="px-4 py-3 rounded-xl bg-amber-50 border border-amber-200 flex flex-wrap items-center gap-2 shrink-0"
            >
              <KeyRound className="w-4 h-4 text-amber-600 shrink-0" />
              <span className="text-xs font-bold text-slate-800">Reset password for {resetTarget}:</span>
              <input
                type="password"
                value={resetPasswordVal}
                onChange={(e) => setResetPasswordVal(e.target.value)}
                placeholder="New password (min 4 chars)"
                autoFocus
                className="flex-1 min-w-[180px] px-3 py-1.5 rounded-lg border border-amber-300 bg-white text-xs focus:outline-none focus:ring-2 focus:ring-amber-400"
              />
              <button
                type="submit"
                className="px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold cursor-pointer"
              >
                Save PW
              </button>
              <button
                type="button"
                onClick={() => { setResetTarget(null); setResetPasswordVal(''); }}
                className="px-3 py-1.5 rounded-lg bg-white border border-slate-200 text-slate-600 text-xs font-bold cursor-pointer"
              >
                Cancel
              </button>
            </form>
          )}

          {/* Filter Pills & Search */}
          <div className="flex flex-wrap items-center justify-between gap-2 shrink-0">
            <div className="flex items-center space-x-1.5">
              {(
                [
                  { id: 'all', label: 'All' },
                  { id: 'pending', label: `Pending Approval${stats.pending > 0 ? ` (${stats.pending})` : ''}` },
                  { id: 'approved', label: 'Approved' },
                  { id: 'rejected', label: 'Rejected' }
                ] as Array<{ id: StatusFilter; label: string }>
              ).map((tab) => (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => setFilter(tab.id)}
                  className={`px-3 py-1.5 rounded-lg text-xs font-bold transition-all cursor-pointer border ${
                    filter === tab.id
                      ? 'bg-emerald-600 text-white border-emerald-600 shadow-xs'
                      : 'bg-white text-slate-600 border-slate-200 hover:bg-slate-50'
                  }`}
                >
                  {tab.label}
                </button>
              ))}
            </div>

            <div className="relative w-full sm:w-64">
              <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="text"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Search username or role..."
                className="w-full pl-8 pr-3 py-1.5 rounded-lg border border-slate-200 text-xs text-slate-800 placeholder-slate-400 focus:outline-none focus:ring-2 focus:ring-emerald-500/30 focus:border-emerald-500"
              />
            </div>
          </div>

          {/* Users Table */}
          <div className="flex-1 min-h-0 overflow-y-auto border border-slate-200 rounded-xl">
            <table className="w-full text-left border-collapse text-xs">
              <thead className="sticky top-0 bg-slate-50 border-b border-slate-200 z-10">
                <tr className="text-[10px] font-extrabold uppercase tracking-wider text-slate-500">
                  <th className="py-2.5 px-4">USER</th>
                  <th className="py-2.5 px-3">ROLE</th>
                  <th className="py-2.5 px-3">STATUS</th>
                  <th className="py-2.5 px-3">JOINED / APPROVED</th>
                  <th className="py-2.5 px-4 text-right">ACTIONS</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {filteredUsers.length === 0 ? (
                  <tr>
                    <td colSpan={5} className="py-10 text-center text-slate-400 font-medium">
                      {loading ? 'Loading users...' : 'No operator accounts match this filter.'}
                    </td>
                  </tr>
                ) : (
                  filteredUsers.map((u) => {
                    const isPrimaryAdmin = u.username.toLowerCase() === 'manwa';
                    const isSelf = u.username.toLowerCase() === currentUsername.toLowerCase();
                    const isBusy = busyUser === u.username;

                    return (
                      <tr key={u.username} className="hover:bg-slate-50/70 transition-colors">
                        <td className="py-3 px-4 font-extrabold text-slate-900">
                          {u.username}
                          {isSelf && (
                            <span className="ml-1.5 text-[10px] font-semibold text-indigo-600">(You)</span>
                          )}
                        </td>

                        <td className="py-3 px-3">
                          <span
                            className={`inline-flex px-2 py-0.5 rounded-full text-[10px] font-extrabold uppercase tracking-wider border ${
                              u.role === 'admin'
                                ? 'bg-blue-50 text-blue-700 border-blue-200'
                                : 'bg-emerald-50 text-emerald-700 border-emerald-200'
                            }`}
                          >
                            {u.role === 'admin' ? 'ADMIN' : 'STAFF'}
                          </span>
                        </td>

                        <td className="py-3 px-3">
                          {u.status === 'approved' ? (
                            <span className="inline-flex items-center space-x-1.5 px-2.5 py-0.5 rounded-full text-[11px] font-bold bg-emerald-50 text-emerald-700 border border-emerald-200">
                              <span className="w-1.5 h-1.5 rounded-full bg-emerald-500" />
                              <span>Approved</span>
                            </span>
                          ) : u.status === 'pending' ? (
                            <span className="inline-flex items-center space-x-1.5 px-2.5 py-0.5 rounded-full text-[11px] font-bold bg-amber-50 text-amber-700 border border-amber-200">
                              <span className="w-1.5 h-1.5 rounded-full bg-amber-500 animate-pulse" />
                              <span>Pending</span>
                            </span>
                          ) : (
                            <span className="inline-flex items-center space-x-1.5 px-2.5 py-0.5 rounded-full text-[11px] font-bold bg-rose-50 text-rose-700 border border-rose-200">
                              <span className="w-1.5 h-1.5 rounded-full bg-rose-500" />
                              <span>Rejected</span>
                            </span>
                          )}
                        </td>

                        <td className="py-3 px-3 text-slate-600">
                          <div className="font-semibold text-slate-700">{formatDate(u.approvedAt || u.createdAt)}</div>
                          {u.approvedBy && (
                            <div className="text-[10px] text-slate-400">By: {u.approvedBy}</div>
                          )}
                        </td>

                        <td className="py-3 px-4">
                          <div className="flex items-center justify-end space-x-1.5">
                            {u.status === 'pending' ? (
                              <>
                                <button
                                  type="button"
                                  disabled={isBusy}
                                  onClick={() => handleApprove(u.username)}
                                  className="inline-flex items-center space-x-1 px-2.5 py-1 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white text-[11px] font-bold cursor-pointer disabled:opacity-50"
                                >
                                  <Check className="w-3 h-3" />
                                  <span>Approve</span>
                                </button>
                                <button
                                  type="button"
                                  disabled={isBusy}
                                  onClick={() => handleReject(u.username)}
                                  className="inline-flex items-center space-x-1 px-2.5 py-1 rounded-lg bg-white hover:bg-rose-50 text-rose-600 border border-rose-200 text-[11px] font-bold cursor-pointer disabled:opacity-50"
                                >
                                  <Ban className="w-3 h-3" />
                                  <span>Reject</span>
                                </button>
                              </>
                            ) : (
                              <>
                                <select
                                  value={u.role}
                                  disabled={isBusy || isPrimaryAdmin}
                                  onChange={(e) => handleRoleChange(u.username, e.target.value as 'admin' | 'staff')}
                                  className="px-2 py-1 rounded-lg border border-slate-200 bg-white text-[11px] font-bold text-slate-700 cursor-pointer disabled:opacity-60"
                                >
                                  <option value="staff">Staff</option>
                                  <option value="admin">Admin</option>
                                </select>

                                <button
                                  type="button"
                                  disabled={isBusy}
                                  onClick={() => {
                                    setResetTarget(u.username);
                                    setResetPasswordVal('');
                                  }}
                                  className="inline-flex items-center space-x-1 px-2.5 py-1 rounded-lg bg-white hover:bg-amber-50 text-slate-700 border border-slate-200 text-[11px] font-bold cursor-pointer disabled:opacity-50"
                                  title="Reset Password"
                                >
                                  <KeyRound className="w-3 h-3 text-amber-500" />
                                  <span>Reset PW</span>
                                </button>

                                {u.status === 'approved' ? (
                                  <button
                                    type="button"
                                    disabled={isBusy || isPrimaryAdmin || isSelf}
                                    onClick={() => handleReject(u.username)}
                                    className="px-2.5 py-1 rounded-lg bg-white hover:bg-rose-50 text-rose-600 border border-rose-200 text-[11px] font-bold cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
                                  >
                                    Suspend
                                  </button>
                                ) : (
                                  <button
                                    type="button"
                                    disabled={isBusy}
                                    onClick={() => handleApprove(u.username)}
                                    className="px-2.5 py-1 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white text-[11px] font-bold cursor-pointer disabled:opacity-50"
                                  >
                                    Approve
                                  </button>
                                )}
                              </>
                            )}

                            <button
                              type="button"
                              disabled={isBusy || isPrimaryAdmin || isSelf}
                              onClick={() => handleDelete(u.username)}
                              className="p-1.5 rounded-lg border border-slate-200 text-slate-400 hover:text-rose-600 hover:border-rose-200 hover:bg-rose-50 transition-colors cursor-pointer disabled:opacity-35 disabled:cursor-not-allowed"
                              title="Delete account"
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                            </button>
                          </div>
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>
        </div>

        {/* Footer */}
        <div className="px-6 py-3.5 bg-slate-50 border-t border-slate-100 flex items-center justify-between gap-3">
          <div className="flex items-center space-x-2 text-[11px] text-slate-500">
            <Shield className="w-3.5 h-3.5 text-sky-500 shrink-0" />
            <span>Admin access: approvals take effect immediately across all warehouse stations.</span>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="px-5 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold shadow-xs transition-colors cursor-pointer"
          >
            Done
          </button>
        </div>
      </div>
    </div>,
    document.body
  );
};
