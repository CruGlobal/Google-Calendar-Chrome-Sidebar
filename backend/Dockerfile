# Download and extract the secrets-lambda-extension — it injects the SSM
# parameters under /ecs/calendar-auth/<env>/ (created via `cru application
# secrets create`) into the runtime environment at cold start.
FROM alpine:latest AS extension
RUN mkdir -p /opt/secrets-lambda-extension && \
    wget https://github.com/CruGlobal/secrets-lambda-extension/releases/download/v1.0.0/secrets-lambda-extension-linux-amd64.tar.gz -q -O - | tar -xzC /opt/secrets-lambda-extension/

FROM public.ecr.aws/lambda/nodejs:22
COPY --from=extension /opt/secrets-lambda-extension /opt/secrets-lambda-extension
ENV AWS_LAMBDA_EXEC_WRAPPER=/opt/secrets-lambda-extension/secrets-wrapper

COPY package.json lambda.js ${LAMBDA_TASK_ROOT}/
COPY src/ ${LAMBDA_TASK_ROOT}/src/

CMD ["lambda.handler"]
