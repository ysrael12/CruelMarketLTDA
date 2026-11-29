# Build
FROM maven:3.9-eclipse-temurin-17 AS build
ARG OTEL_JAVA_AGENT_VERSION=2.34.0
WORKDIR /app
RUN mvn -q dependency:get -Dartifact=io.opentelemetry.javaagent:opentelemetry-javaagent:${OTEL_JAVA_AGENT_VERSION} -Dtransitive=false \
    && cp /root/.m2/repository/io/opentelemetry/javaagent/opentelemetry-javaagent/${OTEL_JAVA_AGENT_VERSION}/opentelemetry-javaagent-${OTEL_JAVA_AGENT_VERSION}.jar /otel-javaagent.jar
COPY pom.xml .
RUN mvn dependency:go-offline -B
COPY src ./src
RUN mvn package -DskipTests

# Runtime
FROM eclipse-temurin:21-jre
WORKDIR /app
COPY --from=build /app/target/*.jar app.jar
COPY --from=build /otel-javaagent.jar /otel-javaagent.jar
ENV OTEL_SDK_DISABLED=true
EXPOSE 8082
ENTRYPOINT ["java", "-javaagent:/otel-javaagent.jar", "-jar", "app.jar"]