# 无向共现图。log1p 限制高频对的影响。确定性单层模块度局部移动。
# 0 表示无合格边。群组只是访问模式信号，不是经确认的语义关系。
N <- nrow(nodes)
ids <- nodes$id
community <- seq_len(N)
deg <- nodes$degree
if (nrow(links) > 0) {
  i <- match(links$a, ids)
  j <- match(links$b, ids)
  stopifnot(!anyNA(c(i, j)), all(i != j), all(links$n >= 2))
  from <- c(i, j)
  to <- c(j, i)
  w <- rep(log1p(links$n), 2)
  stopifnot(all(tabulate(from, N) == deg))
  edges <- split(seq_along(from), factor(from, levels = seq_len(N)))
  strength <- vapply(edges, function(k) sum(w[k]), numeric(1))
  tot <- strength
  mass <- sum(strength)
  for (sweep in seq_len(30)) {
    changed <- FALSE
    for (u in which(deg > 0)) {
      idx <- edges[[u]]
      old <- community[u]
      tot[old] <- tot[old] - strength[u]
      groups <- community[to[idx]]
      choices <- unique(c(old, sort(groups)))
      within <- vapply(choices, function(g) sum(w[idx[groups == g]]), numeric(1))
      gain <- within - tot[choices] * strength[u] / mass
      best <- choices[which.max(gain)]
      if (max(gain) > gain[1] + 1e-10) {
        community[u] <- best
        changed <- TRUE
      }
      tot[community[u]] <- tot[community[u]] + strength[u]
    }
    if (!changed) break
  }
  across <- which(community[i] != community[j])
  emit("crossing", across)
  # 只查有边节点的高连接度，不因大量孤立节点把正常度数判异常。
  nz <- deg[deg > 0]
  cutoff <- unname(quantile(nz, 0.75)) + 1.5 * IQR(nz)
  emit("anomalies", ids[deg > cutoff])
}
size <- tabulate(community, nbins = N)
community[deg == 0] <- 0
emit("clusters", as.numeric(t(cbind(ids, community, c(0, size)[community + 1]))))
