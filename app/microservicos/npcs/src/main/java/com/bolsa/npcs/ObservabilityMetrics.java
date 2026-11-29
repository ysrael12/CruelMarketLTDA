package com.bolsa.npcs;

import io.opentelemetry.api.GlobalOpenTelemetry;
import io.opentelemetry.api.common.AttributeKey;
import io.opentelemetry.api.common.Attributes;
import io.opentelemetry.api.metrics.DoubleHistogram;
import io.opentelemetry.api.metrics.LongCounter;
import io.opentelemetry.api.metrics.Meter;

final class ObservabilityMetrics {
    private static final Meter METER = GlobalOpenTelemetry.getMeter("cruelmarket.npcs");
    private static final AttributeKey<String> OUTCOME = AttributeKey.stringKey("outcome");
    private static final LongCounter GENERATED = METER.counterBuilder("npc.orders.generated").setUnit("{order}").build();
    private static final LongCounter PUBLISHED = METER.counterBuilder("npc.orders.published").setUnit("{order}").build();
    private static final LongCounter SIMULATED = METER.counterBuilder("npc.orders.simulated").setUnit("{order}").build();
    private static final DoubleHistogram ROUND_DURATION = METER.histogramBuilder("npc.round.duration").setUnit("s").build();

    private ObservabilityMetrics() {}

    static void generated() {
        GENERATED.add(1);
    }

    static void published() {
        PUBLISHED.add(1);
    }

    static void simulated() {
        SIMULATED.add(1);
    }

    static void round(double seconds, String outcome) {
        ROUND_DURATION.record(seconds, Attributes.of(OUTCOME, outcome));
    }
}
