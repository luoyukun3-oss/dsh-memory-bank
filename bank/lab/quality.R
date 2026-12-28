# Base R only. The threshold grid uses the original calibration set only.
counts <- function(d, t) {
  hit <- d$eligible == 1 & d$score >= t
  c(sum(d$label == 1), sum(hit & d$label == 1),
    sum(d$label == 0), sum(hit & d$label == 0))
}
train <- subset(rows, split == 0)
valid <- subset(rows, split == 1)
stopifnot(nrow(train) > 0, nrow(valid) > 0)
grid <- sort(unique(c(0.8, 0.9, 1, 1.05, 1.1, 1.15, 1.2, 1.25, 1.3, 1.4, 1.5, 1.75, 2, current)))
scores <- t(vapply(grid, function(t) counts(train, t), numeric(4)))
best <- order(scores[,4], -scores[,2], abs(grid - current), -grid)[1]
chosen <- grid[best]
emit("chosen", chosen)
emit("training", c(counts(train, current), counts(train, chosen)))
emit("validation", c(counts(valid, current), counts(valid, chosen)))
emit("withoutCopies", counts(subset(train, copies == 0), current))
emit("grid", as.numeric(t(cbind(grid, scores))))
emit("lengthGate", c(sum(train$eligible == 1), sum(valid$eligible == 1)))

# 逐项核对自动召回意图规则。只计算指定题组内的次数，不据此估算总体误报率。
if (exists("intent")) {
  tally <- function(s) {
    d <- subset(intent, split == s)
    pos <- d$label == 1
    neg <- !pos
    before <- d$strong == 1
    allowed <- d$allowed == 1
    after <- before & allowed
    near <- d$near == 1
    cue <- d$cue == 1
    stopifnot(any(pos), any(neg), !any(before & near), !any(allowed & d$eligible == 0))
    c(sum(pos), sum(pos & before), sum(pos & after), sum(pos & !allowed & d$eligible == 1),
      sum(neg), sum(neg & before), sum(neg & after), sum(neg & near), sum(neg & near & allowed),
      sum(neg & cue), sum(neg & (cue | before | near)), sum(neg & (cue | ((before | near) & allowed))),
      sum(d$copies > 0))
  }
  emit("gates", as.numeric(vapply(0:2, tally, numeric(13))))
}


# 仅展示既有计分公式在不同假设下的数值，不能当作学习到的遗忘率。
age <- c(0, 24, 7 * 24, 30 * 24, 90 * 24)
rates <- c(0.990, 0.995, 0.998, 0.999)
decay <- expand.grid(hours = age, base = rates)
decay$multiplier <- 0.35 + 0.65 * decay$base ^ decay$hours
emit("decay", as.numeric(t(decay)))
importance <- expand.grid(level = 1:5, slope = c(0.1, 0.15, 0.2))
importance$multiplier <- 1 + importance$slope * (importance$level - 3)
emit("importance", as.numeric(t(importance)))

# 配对单位是问题。先按题取多次中位数，再在题之间重采样。
if (exists("bench")) {
  stopifnot(nrow(bench) > 0, all(is.finite(as.matrix(bench))))
  byq <- aggregate(cbind(indexed, rust) ~ id, bench, median)
  delta <- byq$rust - byq$indexed
  set.seed(20261228)
  boot <- replicate(5000, median(delta[sample.int(length(delta), replace = TRUE)]))
  emit("paired", c(length(delta), sum(delta < 0), sum(delta > 0),
                   median(delta), quantile(boot, c(0.025, 0.975))))
}
