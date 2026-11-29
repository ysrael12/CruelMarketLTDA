package com.bolsa.server;

import io.opentelemetry.api.GlobalOpenTelemetry;
import io.opentelemetry.api.common.AttributeKey;
import io.opentelemetry.api.common.Attributes;
import io.opentelemetry.api.metrics.DoubleHistogram;
import io.opentelemetry.api.metrics.LongCounter;
import io.opentelemetry.api.metrics.LongHistogram;
import io.opentelemetry.api.metrics.Meter;

final class ObservabilityMetrics {
    private static final Meter METER = GlobalOpenTelemetry.getMeter("cruelmarket.order");
    private static final AttributeKey<String> OUTCOME = AttributeKey.stringKey("outcome");
    private static final AttributeKey<String> DESTINATION = AttributeKey.stringKey("messaging.destination.name");
    private static final LongCounter ORDERS = METER.counterBuilder("order.received").setUnit("{order}").build();
    private static final LongCounter TRADES = METER.counterBuilder("trade.executed").setUnit("{trade}").build();
    private static final LongCounter PUBLISH_FAILURES = METER.counterBuilder("messaging.publish.failures").setUnit("{failure}").build();
    private static final DoubleHistogram ORDER_DURATION = METER.histogramBuilder("order.processing.duration").setUnit("s").build();
    private static final LongHistogram QUANTITY = METER.histogramBuilder("trade.quantity").setUnit("{share}").ofLongs().build();

    private ObservabilityMetrics() {}

    static void order(String outcome, double seconds) {
        Attributes attributes = Attributes.of(OUTCOME, outcome);
        ORDERS.add(1, attributes);
        ORDER_DURATION.record(seconds, attributes);
    }

    static void trade(int quantity) {
        TRADES.add(1);
        QUANTITY.record(quantity);
    }

    static void publishFailure(String destination) {
        PUBLISH_FAILURES.add(1, Attributes.of(DESTINATION, destination, OUTCOME, "publish"));
    }
}
