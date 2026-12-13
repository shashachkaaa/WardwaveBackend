-- CreateTable
CREATE TABLE "ward_traffic_rules" (
    "id" SERIAL NOT NULL,
    "kind" TEXT NOT NULL,
    "config" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ward_traffic_rules_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ward_traffic_moves" (
    "ruleId" INTEGER NOT NULL,
    "userId" BIGINT NOT NULL,
    "added" BOOLEAN NOT NULL,

    CONSTRAINT "ward_traffic_moves_pkey" PRIMARY KEY ("ruleId","userId")
);

-- CreateTable
CREATE TABLE "ward_traffic_events" (
    "id" SERIAL NOT NULL,
    "message" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ward_traffic_events_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "ward_traffic_rules_kind_enabled_idx" ON "ward_traffic_rules"("kind", "enabled");
