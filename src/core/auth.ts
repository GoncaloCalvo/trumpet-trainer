// auth.ts — client-side account session for M6a. Mechanism (locked): stateless
// JWT bearer auth. login/signup return a token we keep in localStorage and
// replay as an Authorization header. Accounts are OPTIONAL: with no token
// stored, authedFetch is a plain fetch and the whole app runs anonymously, so
// the practice loop never depends on being signed in.

const TOKEN_KEY = "tt.authToken";

/** What the UI needs to know about the signed-in user. */
export interface AuthUser {
  email: string;
}

interface AuthResponse {
  token: string;
  email: string;
}

type Listener = (user: AuthUser | null) => void;

export class AuthClient {
  private token: string | null = localStorage.getItem(TOKEN_KEY);
  private user: AuthUser | null = null;
  private listeners = new Set<Listener>();

  get currentUser(): AuthUser | null {
    return this.user;
  }

  get isAuthed(): boolean {
    return this.token !== null;
  }

  /** Subscribe to auth-state changes (login / logout / restore). */
  onChange(fn: Listener): void {
    this.listeners.add(fn);
  }

  private emit(): void {
    for (const fn of this.listeners) fn(this.user);
  }

  /** fetch with the bearer token attached when signed in; plain fetch otherwise. */
  authedFetch(input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> {
    if (!this.token) return fetch(input, init);
    const headers = new Headers(init.headers);
    headers.set("Authorization", `Bearer ${this.token}`);
    return fetch(input, { ...init, headers });
  }

  /**
   * Restore a session on boot: if a token is stored, confirm it still works via
   * /me. An expired/tampered token is cleared silently (fall back to anonymous)
   * rather than stranding the user in a broken logged-in state.
   */
  async init(): Promise<void> {
    if (!this.token) return;
    try {
      const res = await this.authedFetch("/api/auth/me");
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = (await res.json()) as { email: string };
      this.user = { email: data.email };
    } catch {
      this.clear();
    }
    this.emit();
  }

  async signup(email: string, password: string): Promise<void> {
    await this.submit("/api/auth/signup", email, password);
  }

  async login(email: string, password: string): Promise<void> {
    await this.submit("/api/auth/login", email, password);
  }

  logout(): void {
    this.clear();
    this.emit();
  }

  /** POST credentials; on success store the token + user and notify listeners. */
  private async submit(url: string, email: string, password: string): Promise<void> {
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email, password }),
    });
    if (!res.ok) {
      // The backend returns { detail } for 401/409/422 (e.g. "Incorrect email
      // or password", "That email is already registered").
      const payload = (await res.json().catch(() => null)) as { detail?: string } | null;
      throw new Error(payload?.detail ?? `HTTP ${res.status}`);
    }
    const data = (await res.json()) as AuthResponse;
    this.token = data.token;
    this.user = { email: data.email };
    localStorage.setItem(TOKEN_KEY, data.token);
    this.emit();
  }

  private clear(): void {
    this.token = null;
    this.user = null;
    localStorage.removeItem(TOKEN_KEY);
  }
}
