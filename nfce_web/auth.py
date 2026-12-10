"""
Login do NFCe Reader.

- E-mail e senha: funciona sem configurar nada (senha guardada com hash do Werkzeug).
- Google (opcional): aparece na tela quando GOOGLE_CLIENT_ID e GOOGLE_CLIENT_SECRET
  estao definidos. Usa o fluxo OAuth "authorization code" com chamadas HTTP simples.

A sessao fica num cookie assinado com SECRET_KEY, entao sobrevive a reinicios do
container desde que SECRET_KEY seja sempre a mesma (secret do Worker).

NFCE_EMAILS_PERMITIDOS (opcional): lista separada por virgula. Se definida, so esses
e-mails podem criar conta/entrar. Vazia = qualquer pessoa pode criar conta.
"""

import functools
import os
import secrets
from urllib.parse import urlencode

import requests
from flask import (Blueprint, current_app, flash, g, jsonify, redirect, render_template,
                   request, session, url_for)
from werkzeug.security import check_password_hash, generate_password_hash

from .storage import IntegrityError

bp = Blueprint("auth", __name__)

GOOGLE_AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth"
GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token"
GOOGLE_USERINFO_URL = "https://openidconnect.googleapis.com/v1/userinfo"
MIN_PASSWORD = 8


def _repo():
    return current_app.config["NFCE_REPO"]


def google_enabled():
    return bool(os.environ.get("GOOGLE_CLIENT_ID") and os.environ.get("GOOGLE_CLIENT_SECRET"))


def email_allowed(email):
    allowed = {e.strip().lower() for e in os.environ.get("NFCE_EMAILS_PERMITIDOS", "").split(",") if e.strip()}
    return not allowed or email.strip().lower() in allowed


def _login_user(user):
    session.clear()
    session["user_id"] = user["id"]
    session.permanent = True
    _repo().touch_login(user["id"])


def load_current_user():
    g.user = None
    user_id = session.get("user_id")
    if user_id is not None:
        g.user = _repo().get_user(user_id)
        if g.user is None:
            session.clear()


def login_required(view):
    @functools.wraps(view)
    def wrapped(*args, **kwargs):
        if g.get("user") is None:
            if request.path.startswith("/api/"):
                return jsonify({"success": False, "login_required": True,
                                "message": "Entre na sua conta para continuar."}), 401
            return redirect(url_for("auth.login", next=request.full_path if request.query_string else request.path))
        return view(*args, **kwargs)
    return wrapped


def _safe_next(target):
    if target and target.startswith("/") and not target.startswith("//"):
        return target
    return url_for("index")


@bp.route("/login", methods=["GET", "POST"])
def login():
    if g.get("user"):
        return redirect(url_for("index"))
    mode = request.values.get("modo", "entrar")
    if request.method == "POST":
        email = (request.form.get("email") or "").strip().lower()
        password = request.form.get("senha") or ""
        nome = (request.form.get("nome") or "").strip()
        next_url = _safe_next(request.form.get("next"))

        if not email or "@" not in email:
            flash("Informe um e-mail válido.", "error")
        elif not email_allowed(email):
            flash("Este e-mail não tem acesso ao app.", "error")
        elif mode == "criar":
            if len(password) < MIN_PASSWORD:
                flash(f"A senha precisa ter pelo menos {MIN_PASSWORD} caracteres.", "error")
            elif _repo().get_user_by_email(email):
                flash("Já existe uma conta com este e-mail. Entre com ela.", "error")
                mode = "entrar"
            else:
                try:
                    user = _repo().create_user(email, nome, generate_password_hash(password))
                except IntegrityError:
                    flash("Já existe uma conta com este e-mail.", "error")
                else:
                    _login_user(user)
                    return redirect(next_url)
        else:
            user = _repo().get_user_by_email(email)
            if user and user.get("senha_hash") and check_password_hash(user["senha_hash"], password):
                _login_user(user)
                return redirect(next_url)
            if user and not user.get("senha_hash"):
                flash("Esta conta entra pelo Google.", "error")
            else:
                flash("E-mail ou senha incorretos.", "error")

    return render_template("login.html", modo=mode, google_enabled=google_enabled(),
                           next=request.values.get("next", ""))


@bp.route("/logout", methods=["POST", "GET"])
def logout():
    session.clear()
    return redirect(url_for("auth.login"))


def _google_redirect_uri():
    return os.environ.get("GOOGLE_REDIRECT_URI") or url_for("auth.google_callback", _external=True)


@bp.route("/login/google")
def google_login():
    if not google_enabled():
        flash("Login com Google ainda não foi configurado.", "error")
        return redirect(url_for("auth.login"))
    state = secrets.token_urlsafe(24)
    session["oauth_state"] = state
    session["oauth_next"] = _safe_next(request.args.get("next"))
    params = {
        "client_id": os.environ["GOOGLE_CLIENT_ID"],
        "redirect_uri": _google_redirect_uri(),
        "response_type": "code",
        "scope": "openid email profile",
        "state": state,
        "prompt": "select_account",
    }
    return redirect(f"{GOOGLE_AUTH_URL}?{urlencode(params)}")


@bp.route("/login/google/callback")
def google_callback():
    if not google_enabled():
        return redirect(url_for("auth.login"))
    expected = session.pop("oauth_state", None)
    next_url = session.pop("oauth_next", None) or url_for("index")
    if not expected or request.args.get("state") != expected or "code" not in request.args:
        flash("Não foi possível entrar com o Google. Tente de novo.", "error")
        return redirect(url_for("auth.login"))
    try:
        token_resp = requests.post(GOOGLE_TOKEN_URL, data={
            "code": request.args["code"],
            "client_id": os.environ["GOOGLE_CLIENT_ID"],
            "client_secret": os.environ["GOOGLE_CLIENT_SECRET"],
            "redirect_uri": _google_redirect_uri(),
            "grant_type": "authorization_code",
        }, timeout=15)
        token_resp.raise_for_status()
        access_token = token_resp.json()["access_token"]
        info_resp = requests.get(GOOGLE_USERINFO_URL, headers={"Authorization": f"Bearer {access_token}"}, timeout=15)
        info_resp.raise_for_status()
        info = info_resp.json()
    except (requests.RequestException, KeyError, ValueError) as exc:
        current_app.logger.error("Falha no login Google: %s", exc)
        flash("Não foi possível entrar com o Google. Tente de novo.", "error")
        return redirect(url_for("auth.login"))

    email = (info.get("email") or "").lower()
    if not email or not info.get("email_verified"):
        flash("O Google não confirmou o e-mail desta conta.", "error")
        return redirect(url_for("auth.login"))
    if not email_allowed(email):
        flash("Este e-mail não tem acesso ao app.", "error")
        return redirect(url_for("auth.login"))

    repo = _repo()
    user = repo.get_user_by_email(email)
    if user is None:
        user = repo.create_user(email, info.get("name", ""), None, info.get("sub"))
    elif not user.get("google_sub"):
        repo.link_google(user["id"], info.get("sub"), info.get("name", ""))
    _login_user(user)
    return redirect(_safe_next(next_url))
