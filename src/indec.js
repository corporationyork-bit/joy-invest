} else if (u.pathname === "/closeall") {
  const pos = await posisi(env);
  for (const p of pos) {
    if (env.LIVE === "true") await tutupPosisi(env, s, p.id, "close all");
    else catat(s, "[SIMULASI] close " + p.id);
  }
  await save(env, s);
}
